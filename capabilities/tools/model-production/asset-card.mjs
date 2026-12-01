import { Matrix4, Vector3, Quaternion } from 'three';
import { readModel } from '../scene/portable.mjs';
import { problem } from '../../../core/errors.mjs';

const reject = message => { throw problem(422, message, 'ASSET_MEASUREMENT_UNAVAILABLE'); };
const cross = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

function hull(points) {
  points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const lower = [], upper = [];
  for (const point of points) {
    while (lower.length > 1 && cross(lower.at(-2), lower.at(-1), point) <= 0) lower.pop();
    lower.push(point);
  }
  for (let i = points.length - 1; i >= 0; i--) {
    while (upper.length > 1 && cross(upper.at(-2), upper.at(-1), points[i]) <= 0) upper.pop();
    upper.push(points[i]);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

// Smallest footprint rectangle with the GLB's +Y kept upright. Each caliper
// advances around the convex hull once as the candidate edge turns.
function uprightObb(points, minY, maxY) {
  const outline = hull(points), n = outline.length;
  if (n < 2) reject('模型没有可度量的水平外形。');
  const axes = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const dot = (i, x, z) => outline[i][0] * x + outline[i][1] * z;
  let cursors, best;
  for (let i = 0; i < n; i++) {
    const a = outline[i], b = outline[(i + 1) % n];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!length) continue;
    const x = (b[0] - a[0]) / length, z = (b[1] - a[1]) / length;
    const dirs = axes.map(([u, v]) => [u * x - v * z, u * z + v * x]);
    if (!cursors) cursors = dirs.map(([dx, dz]) => {
      let j = 0;
      for (let k = 1; k < n; k++) if (dot(k, dx, dz) > dot(j, dx, dz)) j = k;
      return j;
    });
    const [hiU, negLoU, hiV, negLoV] = dirs.map(([dx, dz], k) => {
      let j = cursors[k];
      for (let step = 0; step < n - 1; step++) {
        const next = (j + 1) % n;
        if (dot(next, dx, dz) < dot(j, dx, dz)) break;
        j = next;
      }
      cursors[k] = j;
      return dot(j, dx, dz);
    });
    let width = hiU + negLoU, depth = hiV + negLoV;
    const area = width * depth;
    if (best && area >= best.area * (1 - 1e-12)) continue;
    const u = (hiU - negLoU) / 2, v = (hiV - negLoV) / 2;
    let yaw = -Math.atan2(z, x) * 180 / Math.PI;
    while (yaw < -90) yaw += 180;
    while (yaw >= 90) yaw -= 180;
    if (yaw > 45 || yaw < -45) {
      yaw += yaw > 45 ? -90 : 90;
      [width, depth] = [depth, width];
    }
    best = { area, center: [x * u - z * v, (minY + maxY) / 2, z * u + x * v],
      halfSize: [width / 2, (maxY - minY) / 2, depth / 2], yaw };
  }
  if (!best) reject('模型缺少可测量的顶点。');
  const { area, ...obb } = best;
  return obb;
}

function triangleIndices(mode, tri) {
  if (mode === 4) return [tri * 3, tri * 3 + 1, tri * 3 + 2];
  if (mode === 5) return [tri, tri + 1, tri + 2];
  return [0, tri + 1, tri + 2];
}

function skinMatrices(skin) {
  if (!skin) return null;
  const bind = skin.getInverseBindMatrices(), values = [];
  return skin.listJoints().map((node, i) => {
    const m = new Matrix4().fromArray(node.getWorldMatrix());
    return bind ? m.multiply(new Matrix4().fromArray(bind.getElement(i, values))) : m;
  });
}

function nodeTransforms(node) {
  const base = new Matrix4().fromArray(node.getWorldMatrix());
  const ext = node.getExtension('EXT_mesh_gpu_instancing');
  if (!ext) return [base];
  const attrs = ext.listAttributes();
  if (!attrs.length || attrs.some(a => a.getCount() !== attrs[0].getCount())) reject('模型实例化数据不完整。');
  if (attrs[0].getCount() > 65536) reject('模型实例数量超出测量范围。');
  const t = ext.getAttribute('TRANSLATION'), r = ext.getAttribute('ROTATION'), s = ext.getAttribute('SCALE');
  const v = [], translation = new Vector3(), rotation = new Quaternion(), scale = new Vector3();
  return Array.from({ length: attrs[0].getCount() }, (_, i) => {
    translation.fromArray(t ? t.getElement(i, v) : [0, 0, 0]);
    rotation.fromArray(r ? r.getElement(i, v) : [0, 0, 0, 1]);
    scale.fromArray(s ? s.getElement(i, v) : [1, 1, 1]);
    return base.clone().multiply(new Matrix4().compose(translation, rotation, scale));
  });
}

function transformedVertices(primitive, node, transform, joints) {
  const coords = primitive.getAttribute('POSITION');
  if (!coords || coords.getType() !== 'VEC3') reject('网格顶点位置不可读取。');
  const positions = new Float64Array(coords.getCount() * 3);
  const weights = node.getWeights().length ? node.getWeights() : node.getMesh().getWeights();
  const targets = primitive.listTargets().map(target => target.getAttribute('POSITION'));
  const sets = [];
  if (joints) {
    for (let i = 0; primitive.getAttribute('JOINTS_' + i); i++) {
      const indices = primitive.getAttribute('JOINTS_' + i), influence = primitive.getAttribute('WEIGHTS_' + i);
      if (!influence) reject('骨骼权重不可读取。');
      sets.push([indices, influence]);
    }
    if (!sets.length) reject('蒙皮模型缺少骨骼权重。');
  }
  const values = [], ji = [], wi = [], p = new Vector3(), moved = new Vector3(), sum = new Vector3();
  for (let i = 0; i < coords.getCount(); i++) {
    p.fromArray(coords.getElement(i, values));
    targets.forEach((target, k) => {
      if (target && weights[k]) p.addScaledVector(moved.fromArray(target.getElement(i, values)), weights[k]);
    });
    if (sets.length) {
      sum.set(0, 0, 0);
      let total = 0;
      for (const [ids, ws] of sets) {
        ids.getElement(i, ji);
        ws.getElement(i, wi);
        for (let k = 0; k < wi.length; k++) if (wi[k] > 0) {
          if (!joints[ji[k]]) reject('蒙皮权重引用了无效骨骼。');
          sum.addScaledVector(moved.copy(p).applyMatrix4(joints[ji[k]]), wi[k]);
          total += wi[k];
        }
      }
      if (!total) reject('蒙皮顶点没有有效的绑定权重。');
      p.copy(sum).divideScalar(total);
    } else p.applyMatrix4(transform);
    if (!Number.isFinite(p.x + p.y + p.z)) reject('模型有无效的顶点坐标。');
    p.toArray(positions, i * 3);
  }
  return positions;
}

export async function measureModel(bytes, sampleCount = 3072) {
  const { scene } = await readModel(bytes);
  let minY = Infinity, maxY = -Infinity, totalArea = 0, triangleCount = 0, vertexCount = 0;
  const parts = [], outline = [];
  let chunk = [];
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), edge = new Vector3(), side = new Vector3();
  scene.traverse(node => {
    const mesh = node.getMesh();
    if (!mesh) return;
    const joints = skinMatrices(node.getSkin());
    for (const transform of nodeTransforms(node)) for (const primitive of mesh.listPrimitives()) {
      const mode = primitive.getMode();
      if (![4, 5, 6].includes(mode)) continue;
      if (joints && node.getExtension('EXT_mesh_gpu_instancing')) reject('请先导出已展开的蒙皮实例模型。');
      const count = primitive.getAttribute('POSITION')?.getCount() ?? 0;
      vertexCount += count;
      if (vertexCount > 4e6) reject('模型展开后超过 400 万顶点，请先优化网格。');
      const vertices = transformedVertices(primitive, node, transform, joints);
      const indices = primitive.getIndices()?.getArray(), size = indices ? indices.length : count;
      const triangles = mode === 4 ? size / 3 : size - 2;
      if (!Number.isInteger(triangles) || triangles < 1) reject('模型三角面索引不完整。');
      triangleCount += triangles;
      if (triangleCount > 5e6) reject('模型展开后超过 500 万个三角面。');
      const areas = new Float64Array(triangles), seen = new Uint8Array(count);
      for (let i = 0; i < triangles; i++) {
        const ids = triangleIndices(mode, i);
        for (let k = 0; k < 3; k++) {
          const index = indices ? indices[ids[k]] : ids[k];
          if (!Number.isInteger(index) || index < 0 || index >= count) reject('模型三角面引用了无效的顶点。');
          [a, b, c][k].fromArray(vertices, index * 3);
          if (!seen[index]) {
            seen[index] = 1;
            const x = vertices[index * 3], y = vertices[index * 3 + 1], z = vertices[index * 3 + 2];
            minY = Math.min(minY, y); maxY = Math.max(maxY, y);
            chunk.push([x, z]);
            if (chunk.length === 8192) { outline.push(...hull(chunk)); chunk = []; }
          }
        }
        totalArea += edge.subVectors(b, a).cross(side.subVectors(c, a)).length() / 2;
        areas[i] = totalArea;
      }
      parts.push({ vertices, indices, mode, areas });
    }
  });
  if (!(totalArea > 0) || !Number.isFinite(totalArea)) reject('模型没有可采样的三角形表面。');
  if (chunk.length === 1) outline.push(chunk[0]);
  else if (chunk.length) outline.push(...hull(chunk));
  const obb = uprightObb(outline, minY, maxY);
  const points = [];
  let partIndex = 0, triangle = 0, seed = 0x78d43bf5;
  const random = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  for (let i = 0; i < sampleCount; i++) {
    const target = ((i + 0.5) / sampleCount) * totalArea;
    while (parts[partIndex].areas.at(-1) < target) { partIndex++; triangle = 0; }
    const { vertices, indices, mode, areas } = parts[partIndex];
    while (areas[triangle] < target) triangle++;
    const [ia, ib, ic] = triangleIndices(mode, triangle).map(k => 3 * (indices ? indices[k] : k));
    const sqrt = Math.sqrt(random()), r = random();
    a.fromArray(vertices, ia).multiplyScalar(1 - sqrt);
    a.addScaledVector(b.fromArray(vertices, ib), sqrt * (1 - r));
    a.addScaledVector(c.fromArray(vertices, ic), sqrt * r);
    points.push(a.toArray());
  }
  return { obb, dimensions: obb.halfSize.map(v => 2 * v), points, sampleCount, triangleCount };
}
