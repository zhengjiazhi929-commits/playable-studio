import { sceneItemsFor } from '../../../agents/planning/parse-spec.mjs';
import { createScenePackage } from './export.mjs';

const MAX_OBJECTS = 96;
const MAX_POSITION = 100;

function problem(message, code = 'INVALID_SCENE', status = 400) {
  return Object.assign(new Error(message), { status, code });
}

function coordinate(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_POSITION) {
    throw problem(`${field} 必须是 −${MAX_POSITION} 到 ${MAX_POSITION} 之间的数字。`);
  }
  return value;
}

function angle(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw problem('朝向必须为有限角度。');
  return ((value % 360) + 360) % 360;
}

function ensureVersion(scene, expected) {
  if (!Number.isInteger(expected) || expected !== scene.version) {
    throw problem(`场景版本已变更，请重新读取最新场景（v${scene.version}）。`, 'SCENE_VERSION_CONFLICT', 409);
  }
}

const GRID_STEP = 2.5;
const columnOffsets = [0, -1, 1, -2, 2, -3, 3];

function layoutHint(asset, assets, clauses) {
  const name = String(asset.name || asset.id);
  const clause = clauses.find(line => line.includes(name) &&
    !assets.some(other => other && other !== asset && line.includes(other.name || other.id))) || '';
  const side = /左侧|左边|左方|靠左/.test(clause) ? -1 : /右侧|右边|右方|靠右/.test(clause) ? 1 : 0;
  let row = 0;
  if (/后排|后方|后侧|靠后|靠墙/.test(clause)) row = -1;
  else if (/前排|前方|前侧|靠前/.test(clause)) row = 1;
  else if (['oven', 'shelf', 'fridge'].includes(asset.kind)) row = -1;
  else if (['table', 'chair', 'plant'].includes(asset.kind)) row = 1;
  return { x: side * GRID_STEP * 1.5, z: row * GRID_STEP, side };
}

// Coordinates supplied by the scene worker take priority. For generated slots,
// reserve a footprint on the graybox grid before the final meshes are available.
function placeSlot(asset, index, hint, occupied) {
  const hasX = asset.x != null, hasZ = asset.z != null;
  if (hasX && hasZ && index === 0) return { x: asset.x, z: asset.z };
  const baseX = hasX ? asset.x : hint.x, baseZ = hasZ ? asset.z : hint.z;
  const keepX = hasX && !hasZ, keepZ = hasZ && !hasX;
  const offsets = keepZ ? Array.from({ length: 161 }, (_, i) => i % 2 ? -(i + 1) / 2 : i / 2) : columnOffsets;
  for (let row = 0; row < 161; row++) {
    const z = baseZ + (row % 2 ? -(row + 1) / 2 : row / 2) * GRID_STEP;
    if (Math.abs(z) > MAX_POSITION || (keepZ && row !== 0)) continue;
    for (const offset of offsets) {
      const x = baseX + offset * GRID_STEP;
      if (Math.abs(x) > MAX_POSITION || (keepX && offset !== 0) ||
          (!hasX && hint.side !== 0 && x * hint.side < 0)) continue;
      if (!occupied.some(pos => Math.abs(pos.x - x) < GRID_STEP && Math.abs(pos.z - z) < GRID_STEP)) {
        const pos = { x, z };
        occupied.push(pos);
        return pos;
      }
    }
  }
  throw problem('给定的布局范围已无可用位置，请调整物体数量或坐标。');
}

export function planScene(spec) {
  if (!Array.isArray(spec?.assets) || !spec.assets.length) throw problem('场景至少需要一个资产。');
  const objects = [];
  const keys = new Set();
  const occupied = [];
  for (const asset of spec.assets) {
    if (asset?.x != null) coordinate(asset.x, 'X');
    if (asset?.z != null) coordinate(asset.z, 'Z');
    if (asset?.x != null && asset?.z != null) occupied.push({ x: asset.x, z: asset.z });
  }
  const items = new Map(sceneItemsFor(spec).map(item => [item.assetKey,item]));
  const notes = Array.isArray(spec.sceneNotes) ? spec.sceneNotes.filter(line => typeof line === 'string') : [];
  const clauses = notes.join('。').split(/[。；;，,\n]/);
  for (const asset of spec.assets) {
    if (typeof asset?.id !== 'string' || !asset.id || asset.id.length > 180 || keys.has(asset.id)) {
      throw problem('资产需要唯一的 ID。');
    }
    keys.add(asset.id);
    const count = asset.instances ?? 1;
    if (!Number.isInteger(count) || count < 1 || objects.length + count > MAX_OBJECTS) {
      throw problem(`实例数必须为正整数，场景最多支持 ${MAX_OBJECTS} 个物体。`);
    }
    const name = String(asset.name ?? asset.id);
    const item = items.get(asset.id);
    const hint = layoutHint(asset, spec.assets, [...item.layoutNotes.map(note => asset.name + ' ' + note), ...clauses]);
    for (let index = 0; index < count; index++) {
      const id = item.instanceIds[index];
      const position = placeSlot(asset, index, hint, occupied);
      objects.push({
        id, assetKey: asset.id, name: count === 1 ? name : `${name} ${index + 1}`,
        kind: String(asset.kind || 'prop'), ...position, rotation: angle(asset.rotation ?? 0),
        modelUrl: null, assetVersion: null,
        anchors: [{ id: `${id}/interaction`, name: 'Interaction', position: [0, 0.7, 0.55] }]
      });
    }
  }
  const xs = objects.map(object => object.x), zs = objects.map(object => object.z);
  const centerX = (Math.min(...xs) + Math.max(...xs)) / 2;
  const centerZ = (Math.min(...zs) + Math.max(...zs)) / 2;
  const extent = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs), 5);
  const overhead = /正俯视|垂直俯视|顶视镜头/.test(notes.join(' '));
  const cameraPosition = overhead ? [centerX, extent * 1.75, centerZ + 0.01] :
    [centerX + extent, extent * 0.92, centerZ + extent * 1.18];
  return {
    version: 1, objects,
    camera: { position: cameraPosition, target: [centerX, 0.5, centerZ], fov: 40 },
    light: { euler: [-52, -34, 0], color: [255, 242, 218], illuminance: 64000 }
  };
}

export function replaceAppearance(scene, assetKey, appearance, expectedVersion) {
  ensureVersion(scene, expectedVersion);
  const { modelUrl, assetVersion } = appearance ?? {};
  let decodedPath = '';
  try { if (typeof modelUrl === 'string') decodedPath = decodeURIComponent(modelUrl); } catch {}
  if (!/^\/(?!\/)/.test(decodedPath) || /[\\?#%\u0000-\u001f]/.test(decodedPath) ||
      decodedPath.split('/').some(part => part === '..' || part === '.')) {
    throw problem('模型必须使用项目的本地资源引用。');
  }
  if (!(typeof assetVersion === 'string' && assetVersion.trim()) && !(Number.isSafeInteger(assetVersion) && assetVersion > 0)) {
    throw problem('需要指定可用的模型版本。');
  }
  const matches = scene.objects.filter(object => object.assetKey === assetKey);
  if (!matches.length) throw problem('找不到对应的场景资产。', 'SCENE_ASSET_MISSING', 404);
  if (matches.every(object => object.modelUrl === modelUrl && object.assetVersion === assetVersion)) return scene;
  return {
    ...scene, version: scene.version + 1,
    objects: scene.objects.map(object => object.assetKey === assetKey ? { ...object, modelUrl, assetVersion } : object)
  };
}

export function patchScene(scene, expectedVersion, changes) {
  ensureVersion(scene, expectedVersion);
  if (!Array.isArray(changes) || !changes.length || changes.length > MAX_OBJECTS) throw problem('需要提交有效的物体摆放。');
  const patches = new Map();
  const ids = new Set(scene.objects.map(object => object.id));
  for (const change of changes) {
    if (!change || !ids.has(change.id) || patches.has(change.id)) throw problem('找不到物体或物体重复。');
    const fields = Object.keys(change).filter(key => key !== 'id');
    if (!fields.length || fields.some(key => !['x', 'z', 'rotation'].includes(key))) throw problem('摆放工具只可修改 X、Z 和朝向。');
    const patch = {};
    for (const key of fields) patch[key] = key === 'rotation' ? angle(change[key]) : coordinate(change[key], key.toUpperCase());
    patches.set(change.id, patch);
  }
  const objects = scene.objects.map(object => {
    if(!patches.has(object.id)) return object;
    const patch=patches.get(object.id);
    const updated={...object,...patch};
    if(object.engineTransform && patch.rotation!==undefined){
      const [x,,z]=object.engineTransform.euler;
      updated.engineTransform={...object.engineTransform,euler:[x,patch.rotation,z]};
    }
    return updated;
  });
  if (objects.every((object, index) => ['x', 'z', 'rotation'].every(key => object[key] === scene.objects[index][key]))) return scene;
  return { ...scene, version: scene.version + 1, objects };
}

export async function exportScene({ scene, title, loadModel, engine = 'cocos' }) {
  if (!scene?.objects?.length || scene.objects.length > MAX_OBJECTS) throw problem('尚无可导出的场景。');
  return createScenePackage(scene, String(title || '美术场景'), loadModel, engine);
}

const floorProps = new Set(['counter','shelf','oven','fridge','table','chair','cabinet','sofa','柜台','货架','烤箱','冰箱','餐桌','椅子']);
export function layoutConflicts(scene, spec) {
  // Only flag coincident floor-standing props. Props placed on surfaces may share X/Z.
  const result = [];
  const objects = (scene.objects || []).filter(o => floorProps.has(o.kind));
  for (let i = 0; i < objects.length; i++) {
    const a = objects[i];
    for (const b of objects.slice(i + 1)) {
      if (Math.hypot(a.x - b.x, a.z - b.z) >= 0.08) continue;
      if (spec.overlapPairs?.some(pair => pair.length === 2 &&
        ((pair[0] === a.assetKey && pair[1] === b.assetKey) || (pair[1] === a.assetKey && pair[0] === b.assetKey)))) continue;
      result.push(a.id + ' 与 ' + b.id + ' 的大型道具位置重合。');
    }
  }
  return result;
}
