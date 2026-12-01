import {
  active,
  floorId,
  inBounds,
  issue,
  pointDistance,
  rectangularBounds,
  resolveObject,
  usablePoint,
  worldFront,
} from './spatial-geometry.mjs';
import { isSceneAsset } from '../../../shared/scene-kind.js';

const MAX_CELLS = 80000;
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
function approach(sh, radius) {
  const point = usablePoint(sh.o);
  if (!point) return null;
  let [x, , z] = point;
  if (pointDistance([x, z], sh.polygon) >= radius) return [x, z];
  // The model anchor can be on an appliance, while the person's standing
  // point needs to be one body radius outside it, on that same side.
  let dx = x - sh.o.x,
    dz = z - sh.o.z;
  if (Math.hypot(dx, dz) < 0.001) [dx, dz] = worldFront(sh.o) ?? [0, 0];
  if (Math.hypot(dx, dz) < 0.001) return null;
  const len = Math.hypot(dx, dz);
  dx /= len;
  dz /= len;
  const frontEdge = Math.max(...sh.polygon.map((p) => (p[0] - sh.o.x) * dx + (p[1] - sh.o.z) * dz));
  return [sh.o.x + dx * (frontEdge + radius + 0.02), sh.o.z + dz * (frontEdge + radius + 0.02)];
}
function segmentDistance(a, b, p) {
  const dx = b[0] - a[0],
    dz = b[1] - a[1],
    len = dx * dx + dz * dz;
  const t = len ? clamp(((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / len, 0, 1) : 0;
  return Math.hypot(a[0] + t * dx - p[0], a[1] + t * dz - p[1]);
}
function crosses(a, b, c, d) {
  const side = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
}
function blocksSegment(sh, a, b, r) {
  const bounds = sh.bounds;
  if (
    Math.max(a[0], b[0]) + r < bounds[0] ||
    Math.min(a[0], b[0]) - r > bounds[2] ||
    Math.max(a[1], b[1]) + r < bounds[1] ||
    Math.min(a[1], b[1]) - r > bounds[3]
  )
    return false;
  if (pointDistance(a, sh.polygon) < r || pointDistance(b, sh.polygon) < r) return true;
  return sh.polygon.some((c, i) => crosses(a, b, c, sh.polygon[(i + 1) % 4]) || segmentDistance(a, b, c) < r);
}
export function routeIssue(scene, spatial, rule, phase, shapes) {
  const a = resolveObject(scene, rule.fromId),
    b = resolveObject(scene, rule.toId);
  const ids = [a?.id ?? rule.fromId, b?.id ?? rule.toId];
  const fail = (code, msg, blockers = []) =>
    issue(code, msg, [...new Set([...ids, ...blockers])], 'logic', phase);
  if (!a || !b || !active(a, phase) || !active(b, phase))
    return fail('ROUTE_ENDPOINT_UNAVAILABLE', '当前阶段缺少可用的路线起点或终点。');
  const floor =
    spatial.floors?.find((f) => f.id === (rule.floorId ?? floorId(a) ?? floorId(b))) ??
    (!rule.floorId && !floorId(a) && !floorId(b) && spatial.floors?.length === 1 ? spatial.floors[0] : null);
  if (!floor || !rectangularBounds(floor.bounds) || !Number.isFinite(floor.y))
    return fail('ROUTE_FLOOR_UNVERIFIED', '需要本路线所在楼层的可行走边界和高度。');
  if ([a, b].some((o) => floorId(o) && floorId(o) !== floor.id))
    return fail('ROUTE_LEVEL_LINK_REQUIRED', '跨楼层的路线需要分别验证电梯或楼梯两端的可行走区域。');
  const radius = rule.radius ?? 0.25,
    height = rule.height ?? 1.6;
  if (!(Number.isFinite(radius) && radius > 0 && Number.isFinite(height) && height > 0))
    return fail('ROUTE_CLEARANCE_INVALID', '行走路线的角色半径和高度必须为正数。');
  const aShape = shapes.get(a.id),
    bShape = shapes.get(b.id);
  const pos = (sh, o) =>
    !sh ? null : o.kind === 'character' || o.walkObstacle === false ? [o.x, o.z] : approach(sh, radius);
  const from = pos(aShape, a),
    to = pos(bShape, b);
  if (!from || !to) return fail('ROUTE_ANCHOR_UNVERIFIED', '需要为路线起点和终点标出可站立的交互点。');
  const { bounds } = floor;
  if (![from, to].every((p) => inBounds(p, bounds, radius)))
    return fail('ROUTE_OUT_OF_BOUNDS', '交互位置没有为角色留出楼层边界内的站立空间。');
  const obstacles = [...shapes.values()].filter(
    (s) =>
      active(s.o, phase) &&
      s.o.kind !== 'character' &&
      !isSceneAsset(s.o) &&
      s.o.walkObstacle !== false &&
      s.bottom < floor.y + height - 0.001 &&
      s.top > floor.y + 0.001,
  );
  const blockers = (p, q) => obstacles.filter((s) => blocksSegment(s, p, q, radius));
  const blocked = (p, q) => obstacles.some((s) => blocksSegment(s, p, q, radius));
  const endpointBlocks = [...blockers(from, from), ...blockers(to, to)];
  if (endpointBlocks.length)
    return fail(
      'ROUTE_BLOCKED',
      '取货或交互点前的站立空间被物体占用。',
      endpointBlocks.map((s) => s.o.id),
    );
  const lineBlocks = blockers(from, to);
  if (!lineBlocks.length) return null;
  const step = Math.min(0.25, Math.max(0.08, radius));
  const nx = Math.floor((bounds[2] - bounds[0]) / step) + 1,
    nz = Math.floor((bounds[3] - bounds[1]) / step) + 1;
  if (nx * nz > MAX_CELLS)
    return fail('ROUTE_GRID_LIMIT', '此楼层范围超出本次寻路精度上限，请划定较小的行走区域。');
  const point = (k) => [bounds[0] + (k % nx) * step, bounds[1] + Math.floor(k / nx) * step];
  const reachableNear = (p) => {
    const x = Math.floor((p[0] - bounds[0]) / step),
      z = Math.floor((p[1] - bounds[1]) / step),
      keys = [];
    for (const col of [x, x + 1])
      for (const row of [z, z + 1]) {
        if (col < 0 || row < 0 || col >= nx || row >= nz) continue;
        const k = col + row * nx,
          t = point(k);
        if (inBounds(t, bounds, radius) && !blocked(p, t)) keys.push(k);
      }
    return keys;
  };
  const endpoints = new Set(reachableNear(to)),
    queue = reachableNear(from),
    seen = new Uint8Array(nx * nz);
  for (const k of queue) seen[k] = 1;
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i];
    if (endpoints.has(k)) return null;
    const p = point(k),
      col = k % nx,
      row = Math.floor(k / nx);
    for (const [x, z] of [
      [col - 1, row],
      [col + 1, row],
      [col, row - 1],
      [col, row + 1],
    ]) {
      if (x < 0 || z < 0 || x >= nx || z >= nz) continue;
      const next = z * nx + x;
      if (seen[next]) continue;
      const q = point(next);
      if (inBounds(q, bounds, radius) && !blocked(p, q)) {
        seen[next] = 1;
        queue.push(next);
      }
    }
  }
  return fail(
    'ROUTE_BLOCKED',
    '按角色宽度检查后，起点到终点之间没有可通行的路线。',
    lineBlocks.map((s) => s.o.id),
  );
}
