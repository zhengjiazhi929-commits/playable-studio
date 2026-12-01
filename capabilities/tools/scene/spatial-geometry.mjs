// All layout geometry is in metres, +Y up. The model mount is a child of the
// slot so a generated mesh with a different pivot cannot move interaction nodes.
export const CONTACT = 0.015;
export const vertex = (p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite);
export const point2 = (p) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite);
export const issue = (code, message, ids = [], dimension = 'physical', phase) => ({
  code,
  message,
  objectIds: ids,
  dimension,
  ...(phase ? { phase } : {}),
});

export function validBox(box) {
  return (
    box &&
    vertex(box.center) &&
    vertex(box.halfSize) &&
    box.halfSize.every((v) => v > 0) &&
    Number.isFinite(box.yaw)
  );
}
export function modelMount(card) {
  const box = card?.obb,
    s = card?.uniformScale;
  if (!validBox(box) || !Number.isFinite(s) || s <= 0) return null;
  const reference = card.calibrationSlotScale ?? [1, 1, 1];
  if (!vertex(reference) || reference.some((v) => v <= 0)) return null;
  const scale = reference.map((v) => s / v);
  const [x, y, z] = box.center;
  return {
    position: [-x, box.halfSize[1] - y, -z].map((v, i) => v * scale[i] || 0),
    scale,
  };
}
export function rotate(x, z, yaw) {
  const angle = (yaw * Math.PI) / 180,
    c = Math.cos(angle),
    s = Math.sin(angle);
  return [c * x + s * z, -s * x + c * z];
}
export function slotToWorld(o, [x, y, z]) {
  const scale = o.engineTransform?.scale ?? [1, 1, 1];
  const [dx, dz] = rotate(x * scale[0], z * scale[2], o.rotation ?? 0);
  return [o.x + dx, (o.engineTransform?.y ?? 0) + y * scale[1], o.z + dz];
}
export function calibratedPoint(o, p) {
  const mount = modelMount(o.assetCard);
  return slotToWorld(o, mount ? p.map((v, i) => v * mount.scale[i] + mount.position[i]) : p);
}
const unitBox = { center: [0, 0.5, 0], halfSize: [0.5, 0.5, 0.5], yaw: 0 };
export function shape(o) {
  const scale = o.engineTransform?.scale ?? [1, 1, 1];
  const euler = o.engineTransform?.euler ?? [0, o.rotation ?? 0, 0];
  const upright = (n) => Math.abs(Math.sin((n * Math.PI) / 360)) < 0.00001;
  if (
    !Number.isFinite(o.x) ||
    !Number.isFinite(o.z) ||
    !Number.isFinite(o.rotation ?? 0) ||
    !vertex(scale) ||
    scale.some((v) => v <= 0) ||
    !vertex(euler) ||
    !upright(euler[0]) ||
    !upright(euler[2]) ||
    !Number.isFinite(o.engineTransform?.y ?? 0)
  )
    return null;
  const mount = modelMount(o.assetCard);
  // Engine grayboxes are one-metre cubes with the footprint centred on the slot.
  const box = mount ? o.assetCard.obb : unitBox;
  const half = box.halfSize;
  const visualScale = mount?.scale ?? [1, 1, 1];
  const polygon = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([sx, sz]) => {
    const [x, z] = rotate(sx * half[0], sz * half[2], box.yaw);
    const p = slotToWorld(o, [x * visualScale[0], 0, z * visualScale[2]]);
    return [p[0], p[2]];
  });
  const bottom = o.engineTransform?.y ?? 0;
  return {
    o,
    polygon,
    bounds: [
      Math.min(...polygon.map((p) => p[0])),
      Math.min(...polygon.map((p) => p[1])),
      Math.max(...polygon.map((p) => p[0])),
      Math.max(...polygon.map((p) => p[1])),
    ],
    bottom,
    top: bottom + 2 * half[1] * scale[1] * visualScale[1],
    measured: !!mount || !o.modelUrl,
    samples: mount && Array.isArray(o.assetCard.points) ? o.assetCard.points : null,
  };
}
export function rectangularBounds(b) {
  return Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[0] < b[2] && b[1] < b[3];
}
export function inBounds([x, z], b, margin = 0) {
  return x >= b[0] + margin && x <= b[2] - margin && z >= b[1] + margin && z <= b[3] - margin;
}
function cross(a, b, p) {
  return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
}
export function inside(p, poly, tolerance = 0.00001) {
  // All footprint quadrilaterals are counterclockwise (positive scales).
  return poly.every((a, i) => {
    const b = poly[(i + 1) % poly.length];
    return cross(a, b, p) >= -tolerance * Math.hypot(b[0] - a[0], b[1] - a[1]);
  });
}
export function pointDistance(p, poly) {
  if (inside(p, poly)) return 0;
  let answer = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i],
      b = poly[(i + 1) % poly.length],
      dx = b[0] - a[0],
      dz = b[1] - a[1];
    const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / (dx * dx + dz * dz)));
    answer = Math.min(answer, Math.hypot(a[0] + t * dx - p[0], a[1] + t * dz - p[1]));
  }
  return answer;
}
export function overlapping(a, b) {
  if (
    Math.min(a.top, b.top) - Math.max(a.bottom, b.bottom) <= CONTACT ||
    Math.min(a.bounds[2], b.bounds[2]) - Math.max(a.bounds[0], b.bounds[0]) <= CONTACT ||
    Math.min(a.bounds[3], b.bounds[3]) - Math.max(a.bounds[1], b.bounds[1]) <= CONTACT
  )
    return false;
  for (const poly of [a.polygon, b.polygon]) {
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i],
        q = poly[(i + 1) % poly.length],
        dx = p[1] - q[1],
        dz = q[0] - p[0];
      const len = Math.hypot(dx, dz),
        axis = [dx / len, dz / len];
      const project = (v) => v[0] * axis[0] + v[1] * axis[1];
      const pa = a.polygon.map(project),
        pb = b.polygon.map(project);
      if (Math.min(Math.max(...pa), Math.max(...pb)) - Math.max(Math.min(...pa), Math.min(...pb)) <= CONTACT)
        return false;
    }
  }
  return true;
}
export function worldPoints(s) {
  if (!s.worldPoints) s.worldPoints = s.samples.filter(vertex).map((p) => calibratedPoint(s.o, p));
  return s.worldPoints;
}
function voxels(s, size) {
  if (!s.voxels) s.voxels = new Map();
  if (!s.voxels.has(size))
    s.voxels.set(size, new Set(worldPoints(s).map((p) => p.map((v) => Math.floor(v / size)).join(','))));
  return s.voxels.get(size);
}
// Surface occupancy uses the same shared-voxel idea as GALA's
// utils/pointcloud.py. Surface overlap is approximate, not a solid mesh proof.
export function collision(a, b) {
  if (!overlapping(a, b)) return false;
  if (!a.samples?.length || !b.samples?.length) return true;
  const extent = (s) =>
    Math.min(
      s.top - s.bottom,
      ...[0, 1].map((i) =>
        Math.hypot(s.polygon[i + 1][0] - s.polygon[i][0], s.polygon[i + 1][1] - s.polygon[i][1]),
      ),
    );
  const size = Math.max(0.01, Math.min(0.1, Math.min(extent(a), extent(b)) / 12));
  const va = voxels(a, size),
    vb = voxels(b, size);
  const [small, large] = va.size < vb.size ? [va, vb] : [vb, va];
  if (!small.size) return true;
  let shared = 0;
  for (const v of small) if (large.has(v)) shared++;
  return shared / small.size > 0.1;
}
export function resolveObject(scene, id) {
  const exact = scene.objects.find((o) => o.id === id);
  if (exact) return exact;
  const matches = scene.objects.filter((o) => o.assetKey === id);
  return matches.length === 1 ? matches[0] : null;
}
export const floorId = (o) => o.placement?.floorId ?? o.floorId;
export const active = (o, phase) =>
  o.visible !== false && (!phase || !Array.isArray(o.activePhases) || o.activePhases.includes(phase));
export function worldFront(o) {
  const front = o.assetCard?.front ?? (!o.modelUrl ? [0, 0, 1] : null);
  if (!vertex(front) || Math.hypot(front[0], front[2]) < 1e-6) return null;
  const s = o.engineTransform?.scale ?? [1, 1, 1];
  const visual = modelMount(o.assetCard)?.scale ?? [1, 1, 1];
  return rotate(front[0] * s[0] * visual[0], front[2] * s[2] * visual[2], o.rotation ?? 0);
}
export function usablePoint(o) {
  const local = o.assetCard?.interaction;
  if (vertex(local)) return calibratedPoint(o, local);
  const p = o.anchors?.find((a) => vertex(a.position))?.position;
  return p ? slotToWorld(o, p) : null;
}
