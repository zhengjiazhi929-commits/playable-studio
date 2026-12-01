import { inspectCharacterRig } from '../capabilities/tools/model-production/character-rig.mjs';
import { problem } from '../core/errors.mjs';
import { now } from '../core/events.mjs';
import { lastFile } from '../core/task-state.mjs';
import { isCharacterAsset } from '../shared/character-kind.js';

export { isCharacterAsset };

export function rigRecord(project, asset) {
  const records = project.characterRigs ??= [];
  let record = records.find(item => item.assetKey === asset.id);
  if (!record) {
    record = { assetKey: asset.id, revision: 0, reports: {}, uploads: [] };
    records.push(record);
  }
  return record;
}

export function saveRigReport(project, asset, url, report) {
  const record = rigRecord(project, asset);
  record.reports[url] = { ...record.reports[url], ...report, checkedAt: now() };
  return record.reports[url];
}

// Model review is synchronous for existing prop callers. Character files that
// predate inspection (including catalog uploads) are checked before the
// original review transaction, which rechecks the candidate and source.
export function afterRigInspection(repo, project, asset, url, next) {
  if (!isCharacterAsset(asset) || project.characterRigs?.find(row => row.assetKey === asset.id)?.reports[url]) return next();
  return inspectCharacterRig(repo.file(url).bytes).then(report => {
    repo.change(project.id, p => {
      const current = p.spec.assets.find(row => row.id === asset.id);
      if (!isCharacterAsset(current)) throw problem(409, '角色规格已更新，请刷新。');
      if (!rigRecord(p, current).reports[url]) saveRigReport(p, current, url, report);
    });
    return next();
  });
}

export function requireRig(project, asset, url) {
  if (!isCharacterAsset(asset)) return;
  const check = project.characterRigs?.find(item => item.assetKey === asset.id)?.reports[url];
  if (check?.status !== 'bound')
    throw problem(422, asset.name + '：' + (check?.reason || '请先在角色卡检查这个 GLB 的骨骼绑定。'), 'CHARACTER_RIG_REQUIRED');
}

export function productionModel(project, asset) {
  if (asset.output?.url) return { ...asset.output, label: '已采用模型' };
  if (asset.modelCandidate?.status === 'pending') return { url: asset.modelCandidate.url, version: asset.modelCandidate.version, label: '待美术确认的模型' };
  if (asset.match?.status === 'reuse' && asset.match.url) return { url: asset.match.url, version: asset.match.version, label: '资产库复用模型' };
  const file = lastFile(project, 'model', asset.id);
  if (!file) return null;
  return { url: file.url, version: file.version ?? project.artifacts.filter(f => f.kind === 'model' && f.assetKey === asset.id).indexOf(file) + 1, label: '生成模型' };
}

export function rigInputKey(project, asset) {
  const base = productionModel(project, asset);
  return JSON.stringify([asset.name, asset.kind, asset.parts, asset.description,
    base?.url, base?.version, asset.match?.status, asset.match?.id, asset.match?.version]);
}

export function characterRigView(project, assetKey) {
  const asset = project.spec?.assets.find(row => row.id === assetKey);
  if (!asset) throw problem(404, '未找到角色资产。');
  if (!isCharacterAsset(asset)) throw problem(422, '只有人物角色可进行骨骼绑定检查。');
  const record = project.characterRigs?.find(item => item.assetKey === assetKey);
  const production = productionModel(project, asset);
  const upload = record?.uploads.at(-1);
  const pending = upload && !upload.adoptedAt && upload.parentKey === rigInputKey(project, asset);
  const accepted = !pending && production && record?.uploads.findLast(row => row.adoptedAt && row.url === production.url);
  const source = pending ? { url: upload.url, version: upload.version, label: upload.label } :
    accepted ? { ...production, catalogVersion: production.version, label: '已采用 · ' + accepted.label, version: accepted.version } : production;
  const report = record?.reports[source?.url] ?? null;
  // The previous official GLB remains available alongside its correction,
  // including after the corrected candidate is adopted.
  const original = production && production.url !== source?.url ? production :
    accepted?.parentSource ?? null;
  const history = (record?.uploads ?? []).map(row => ({
    ...row, report: record.reports[row.url] ?? null,
    parentSource: row.parentSource ? { ...row.parentSource, report: record.reports[row.parentSource.url] ?? null } : null,
  }));
  return {
    assetKey, revision: record?.revision ?? 0, source, report, history,
    productionSource: original && original.url !== source?.url ? { ...original, report: record.reports[original.url] ?? null } : null,
    blender: report?.blender ?? null,
    canAdopt: Boolean(pending && report?.status === 'bound'),
    adopted: Boolean(!pending && source && (asset.output?.url === source.url ||
      (asset.match?.status === 'reuse' && asset.match.manual && asset.match.url === source.url))),
  };
}
