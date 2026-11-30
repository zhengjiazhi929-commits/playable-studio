import { log, now } from './events.mjs';
import { roles } from './tool-policy.mjs';

export const labels = {
  parse: '解析需求和验收条件',
  match: '检索并核对可复用模型',
  layout: '搭建占位场景',
  brief: '整理项目美术语言',
  concept: '生成单体概念图',
  segment: '拆分图片组件',
  model: '生成 3D 模型',
  import: '检查模型、材质与分件',
  review: '美术确认模型外观',
  place: '替换场景占位外观',
  check: '核对场景资产与摆放',
};
export const done = (t) => ['done', 'skipped'].includes(t?.status);
export const task = (op, deps = [], asset = null) => ({
  key: asset ? op + ':' + asset.id : op,
  op,
  role: roles[op],
  label: (asset ? asset.name + ' · ' : '') + labels[op],
  assetKey: asset?.id || null,
  deps,
  status: 'queued',
  attempt: 0,
  repairs: 0,
  error: null,
});
export const assetRow = (p, t) => p.spec.assets.find((a) => a.id === t.assetKey);
export const getTask = (p, k) => p.tasks.find((t) => t.key === k);
export const artifactsFor = (p, kind, key) =>
  p.artifacts.filter((a) => !a.superseded && a.kind === kind && a.assetKey === key);
export const lastFile = (p, kind, key) => artifactsFor(p, kind, key).at(-1);
// The project-wide final check depends on every model; grayboxing and the
// other assets can still advance while one artist is taking over.
export function pausedForTask(p, t) {
  if (t.op === 'check') return p.spec.assets.some((asset) => asset.productionPaused);
  return Boolean(t.assetKey && assetRow(p, t)?.productionPaused);
}

export function canClaimTask(p, t) {
  return Boolean(t && ['queued', 'waiting'].includes(t.status) &&
    !pausedForTask(p, t) && t.deps.every((key) => done(getTask(p, key))));
}

export function ownsClaim(p, snapshot, task) {
  const current = getTask(p, task.key);
  return current?.status === 'running' && current.attempt === task.attempt &&
    (assetRow(p, task)?.productionRevision ?? 0) === (assetRow(snapshot, task)?.productionRevision ?? 0) &&
    !pausedForTask(p, task);
}

export function recompute(p) {
  if (['complete', 'draft'].includes(p.status)) return;
  const paused = p.spec.assets.some((asset) => asset.productionPaused);
  if (!paused && done(getTask(p, 'check'))) {
    p.status = 'review';
    return;
  }
  const active = p.tasks.some(
    (t) =>
      (t.status === 'running' && !pausedForTask(p, t)) || canClaimTask(p, t),
  );
  p.status = active
    ? 'running'
    : paused || p.tasks.some((t) => ['failed', 'blocked'].includes(t.status))
      ? 'attention'
      : 'running';
}
export function addArtifact(p, t, kind, url, label, extra = {}) {
  const id = t.key + '-' + kind + '-' + p.artifacts.length;
  p.artifacts.push({ id, kind, url, label, assetKey: t.assetKey, ...extra });
}

export function finishTask(p, t, apply) {
  apply?.(p, t);
  t.status = 'done';
  t.error = null;
  t.finishedAt = now();
  log(p, 'done', t.label + '完成。', t.key);
}

// Agent work is asynchronous; apply its result in the scheduler's project transaction.
export function completeWith(update) {
  return (project, task) => finishTask(project, task, update);
}
