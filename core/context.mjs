import { sceneItemsFor } from '../agents/planning/parse-spec.mjs';
import { assetRow } from './task-state.mjs';

export function taskContext(p, t) {
  const base = {
    role: t.role,
    task: t.label,
    project: p.id,
    specRevision: p.spec.revision || 0,
    tool: t.op,
    dependencies: t.deps,
    mode: p.mode,
  };
  if (t.op === 'parse') return { ...base, brief: p.brief };
  if (t.op === 'match') return { ...base, asset: assetRow(p, t), styleVersion: p.styleVersion };
  if (t.role === 'art')
    return {
      ...base,
      asset: assetRow(p, t),
      styleVersion: p.styleVersion,
      references: p.references,
      styleRules: p.styleRules,
      previousIssue: t.previousIssue || null,
    };
  if (t.role === 'scene')
    return {
      ...base,
      sceneVersion: p.scene?.version || 0,
      objects: p.scene?.objects.map((o) => ({ id: o.id, assetKey: o.assetKey, modelUrl: o.modelUrl })) || [],
      assetKey: t.assetKey,
      sceneNotes: p.spec.sceneNotes,
      sceneRequirements: p.spec.sceneRequirements,
      spatial: p.spec.spatial,
      sceneItems: sceneItemsFor(p.spec),
    };
  return { ...base, assets: p.spec.assets.map((a) => ({ id: a.id, name: a.name, parts: a.parts })) };
}
