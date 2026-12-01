import { modelMount } from '../../tools/scene/spatial-geometry.mjs';

export function engineScene(scene) {
  const { spatial, objects, ...rest } = scene;
  return { ...rest, objects: objects.map(({ assetCard, artistLocked, locked, referenceSize, ...item }) => ({
    ...item, ...(assetCard && { modelMount: modelMount(assetCard) }),
  })) };
}

// Geometry samples and the last accepted placement intent are backend-owned.
// Merge those into the editor's observation; never replace observed transforms with planned ones.
export function sceneWithRecords(observed, reference) {
  if (!observed) return observed;
  const originals = new Map(reference.objects.map(o => [o.id, o]));
  return { ...reference, ...observed, objects: observed.objects.map(o => {
    const record = originals.get(o.id);
    const merged = { ...record, ...o };
    for (const key of ['assetCard','placement','activePhases','artistLocked','locked','referenceSize']) {
      if (record && Object.hasOwn(record, key)) merged[key] = record[key];
      else delete merged[key];
    }
    if (!Object.hasOwn(o, 'modelMount')) delete merged.modelMount;
    if (record?.assetVersion !== o.assetVersion || record?.modelUrl !== o.modelUrl) delete merged.assetCard;
    return merged;
  }) };
}

export function visualBinding(item) {
  const mount = item.assetCard ? modelMount(item.assetCard) : item.modelMount;
  return { id: item.id, modelUrl: item.modelUrl, assetVersion: item.assetVersion,
    ...(mount && {modelMount: mount}), ...(item.initialVisible !== undefined && {initialVisible: item.initialVisible}) };
}
