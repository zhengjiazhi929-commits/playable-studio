import { Color, Matrix4, Triangle, Vector3 } from 'three';
import { readModel } from '../scene/portable.mjs';
import { packPng, rasterize } from './preview.mjs';

const views = [[0, 0.08, 1], [1, 0.32, 0.7], [-0.8, 0.32, -1]];
const tile = 192;

// Render from the candidate bytes, including instance and parent transforms.
// Unsupported or overly large geometry yields no visual evidence, never a mock image.
export async function modelReviewPreview(bytes) {
  let scene;
  try {
    ({ scene } = await readModel(bytes));
  } catch (error) {
    if (error.code === 'INVALID_GLB') return null;
    throw error;
  }
  const nodes = [];
  scene.traverse(node => { if (node.getMesh()) nodes.push(node); });
  const primitives = [], materials = [];
  const points = [new Vector3(), new Vector3(), new Vector3()];
  const normal = new Vector3(), element = [];
  let triangles = 0;
  for (const node of nodes) {
    if (node.getSkin() || node.getExtension('EXT_mesh_gpu_instancing')) return null;
    const transform = new Matrix4().fromArray(node.getWorldMatrix());
    for (const primitive of node.getMesh().listPrimitives()) {
      const coords = primitive.getAttribute('POSITION'), indices = primitive.getIndices();
      if (!coords || coords.getType() !== 'VEC3' || primitive.getMode() !== 4 || primitive.listTargets().length)
        return null;
      const count = indices ? indices.getCount() : coords.getCount();
      triangles += count / 3;
      if (count % 3 || triangles > 60000) return null;
      const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3);
      const indexArray = indices?.getArray();
      for (let i = 0; i < count; i += 3) {
        for (let j = 0; j < 3; j++) {
          const index = indexArray ? indexArray[i + j] : i + j;
          if (!Number.isInteger(index) || index < 0 || index >= coords.getCount()) return null;
          coords.getElement(index, element);
          points[j].fromArray(element).applyMatrix4(transform).toArray(positions, (i + j) * 3);
        }
        Triangle.getNormal(...points, normal);
        for (let j = 0; j < 3; j++) normal.toArray(normals, (i + j) * 3);
      }
      if (!positions.every(Number.isFinite) || !normals.every(Number.isFinite)) return null;
      const rgba = primitive.getMaterial()?.getBaseColorFactor() || [1, 1, 1, 1];
      const srgb = new Color().fromArray(rgba).convertLinearToSRGB().toArray();
      primitives.push({ positions, normals, material: materials.length });
      materials.push({ srgb });
    }
  }
  if (!triangles) return null;
  const width = tile * views.length;
  const sheet = Buffer.alloc(width * tile * 4);
  for (const [index, direction] of views.entries()) {
    const pixels = rasterize(primitives, materials, {
      direction, width: tile, height: tile, maxSamples: 9000000,
    });
    if (!pixels) return null;
    for (let y = 0; y < tile; y++)
      pixels.copy(sheet, (y * width + index * tile) * 4, y * tile * 4, (y + 1) * tile * 4);
  }
  return {
    bytes: packPng(width, tile, sheet, 'Candidate GLB geometry in three orthographic views'),
    mime: 'image/png',
    description: '当前 GLB 默认场景，依次从 +Z、右前方、左后方观察静态几何。仅显示材质基础色；未呈现纹理、透明度、动画或引擎光照。',
  };
}
