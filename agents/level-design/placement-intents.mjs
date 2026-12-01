import { problem } from '../../core/errors.mjs';
import { placeObject } from '../../capabilities/tools/scene/spatial.mjs';

const references = ['supportId', 'faceTargetId', 'floorId'];
const regions = ['left', 'right', 'front', 'back', 'center'];
const directions = ['left', 'right', 'forward', 'back'];

export const placementSchema = {
  type: 'array',
  items: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'string' },
      ...Object.fromEntries(references.map(key => [key, { type: 'string' }])),
      region: { type: 'string', enum: regions },
      direction: { type: 'string', enum: directions },
      distance: { type: 'number', exclusiveMinimum: 0, maximum: 100 },
    },
  },
};

function reject(message) {
  throw problem(422, message, 'SCENE_EDIT_REJECTED');
}

export function authorizeChange(change, permissions) {
  if (!permissions.ids.includes(change.id)) reject('地编不能修改未授权或锁定的物体。');
  const allowed = permissions.operations?.[change.id] ?? ['move'];
  if ((['x', 'y', 'z'].some(k => Object.hasOwn(change, k)) && !allowed.includes('move')) ||
      (Object.hasOwn(change, 'rotation') && !allowed.includes('rotate'))) {
    reject('本次未获该操作的权限：' + change.id);
  }
}

export function resolvePlacements(scene, intents, permissions, spec) {
  if (!Array.isArray(intents) || intents.length > permissions.ids.length) reject('摆放意图清单无效。');
  const objects = scene.objects.slice(), visited = new Set(), changes = [];
  for (const intent of intents) {
    if (!intent || typeof intent !== 'object' ||
        Object.keys(intent).some(key => !Object.hasOwn(placementSchema.items.properties, key)) ||
        references.some(k => intent[k] !== undefined && (typeof intent[k] !== 'string' || !intent[k].trim())) ||
        (intent.region !== undefined && !regions.includes(intent.region)) ||
        (intent.direction !== undefined && !directions.includes(intent.direction)) ||
        (intent.distance !== undefined && (!intent.direction || !Number.isFinite(intent.distance) || intent.distance <= 0 || intent.distance > 100)) ||
        !permissions.ids.includes(intent.id) || visited.has(intent.id)) reject('摆放请求只能使用授权实例、支撑面、方位或朝向目标。');
    visited.add(intent.id);
    const index = objects.findIndex(o => o.id === intent.id);
    if (index < 0) reject('找不到场景实例。');
    const original = objects[index];
    authorizeChange({ id: intent.id, ...(intent.faceTargetId && { rotation: 0 }),
      ...((intent.direction || intent.region || intent.supportId || intent.floorId) && { x: 0 }) }, permissions);
    const placement = placeObject({ ...scene, objects }, intent, spec);
    if (!placement.ok) reject(placement.issues.map(item => item.message).join('；'));
    const placed = placement.object;
    const change = { id: original.id };
    for (const k of ['x','z','rotation']) {
      if (Math.abs(original[k] - placed[k]) > 1e-6) change[k] = placed[k];
    }
    if (Math.abs((original.engineTransform?.y ?? 0) - (placed.engineTransform?.y ?? 0)) > 1e-6)
      change.y = placed.engineTransform?.y ?? 0;
    authorizeChange(change, permissions);
    if (Object.keys(change).length > 1) changes.push(change);
    objects[index] = placed;
  }
  return { objects, changes };
}
