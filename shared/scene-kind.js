// Early project plans sometimes described a scene as a generic prop.
const sceneKinds = new Set(['scene', 'environment', '场景', '场景环境']);
export function isSceneAsset(asset) {
  const kind = String(asset?.kind || '').trim().toLowerCase();
  return sceneKinds.has(kind) ||
    ((!kind || kind === 'prop') && /(?:场景|\bscene|\benvironment)$/iu.test(String(asset?.name || '').trim()));
}
