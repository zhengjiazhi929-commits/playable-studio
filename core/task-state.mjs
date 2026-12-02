import { log, now } from './events.mjs';
import { roles } from './tool-policy.mjs';

export const labels = {
  parse: '解析需求和验收条件',
  match: '检索并核对可复用模型',
  layout: '搭建占位场景',
  feedback: '按美术反馈调整场景',
  brief: '整理项目美术语言',
  concept: '生成单体概念图',
  model: '生成 3D 模型',
  import: '检查模型、材质与所需节点',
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
function assetPaused(p, t) {
  if (t.viewAngle) return false;
  if (t.op === 'check') return p.spec.assets.some((asset) => asset.productionPaused);
  return Boolean(t.assetKey && assetRow(p, t)?.productionPaused);
}

export function pausedForTask(p, t) {
  return (t.role === 'scene' && Boolean(p.sceneControl?.paused)) || assetPaused(p, t);
}

export function hasSceneClaim(p) {
  return p.tasks.some(t => t.role === 'scene' && t.status === 'running');
}

export function pendingSceneFeedback(p) {
  return (p.sceneFeedback || []).filter(row => row.target === 'scene' && row.status !== 'applied');
}

function waitingForModelViews(p, asset) {
  const set = asset?.conceptViews;
  return asset?.match?.status === 'new' && set && set.status !== 'automatic' && (set.status !== 'confirmed' ||
    set.baseArtifactId !== lastFile(p, 'concept', asset.id)?.id);
}

export function activeView(p, t) {
  const asset = assetRow(p, t);
  return asset && asset.match?.status !== 'reuse' && asset.conceptViews?.status === 'editing' &&
    asset.conceptViews.baseArtifactId === t.baseConceptId && lastFile(p, 'concept', asset.id)?.id === t.baseConceptId;
}

export function canClaimTask(p, t) {
  if (!t || !['queued', 'waiting'].includes(t.status) || pausedForTask(p, t) ||
      !t.deps.every(key => done(getTask(p, key)))) return false;
  if (t.viewAngle) return activeView(p, t);
  if (t.op === 'model' && waitingForModelViews(p, assetRow(p, t))) return false;
  if (t.role !== 'scene') return true;
  if (hasSceneClaim(p)) return false;
  const unconfirmed = getTask(p, p.pendingSceneEdit?.taskKey);
  if (unconfirmed?.op === 'feedback' && unconfirmed.key !== t.key) return false;
  if (unconfirmed?.key === t.key && t.op === 'feedback') return true;
  const pending = pendingSceneFeedback(p);
  if (t.op === 'check') return !pending.length;
  // A newly received instruction takes the next available scene slot. Failed
  // instructions and manual adjustments leave the model-binding lane available.
  const next = pending.find(row => getTask(p, row.taskKey)?.status === 'queued');
  if (t.op === 'feedback') return next?.taskKey === t.key;
  return t.op !== 'place' || !next;
}

export function ownsClaim(p, snapshot, task) {
  const current = getTask(p, task.key);
  if (task.viewAngle) return current?.status === 'running' && current.attempt === task.attempt && activeView(p, current);
  // A scene pause waits for the already claimed batch to finish. Asset takeover
  // still fences late model and placement callbacks against the asset revision.
  return current?.status === 'running' && current.attempt === task.attempt &&
    (assetRow(p, task)?.productionRevision ?? 0) === (assetRow(snapshot, task)?.productionRevision ?? 0) &&
    !assetPaused(p, task);
}

export function recompute(p) {
  if (['complete', 'draft'].includes(p.status)) return;
  const paused = p.sceneControl?.paused || p.spec.assets.some(asset => asset.productionPaused || waitingForModelViews(p, asset));
  const feedback = pendingSceneFeedback(p);
  if (!paused && !feedback.length && done(getTask(p, 'check'))) {
    p.status = 'review';
    return;
  }
  const active = p.tasks.some(t => t.status === 'running' || canClaimTask(p, t));
  p.status = active
    ? 'running'
    : paused || feedback.some(row => ['manual', 'failed'].includes(row.status)) ||
        p.tasks.some((t) => ['failed', 'blocked'].includes(t.status))
      ? 'attention'
      : 'running';
}
export function addArtifact(p, t, kind, url, label, extra = {}) {
  const id = t.key + '-' + kind + '-' + p.artifacts.length;
  p.artifacts.push({ id, kind, url, label, assetKey: t.assetKey, ...extra });
  if (kind === 'concept') {
    for (const view of p.tasks) {
      if (view.assetKey === t.assetKey && view.viewAngle && !done(view)) {
        view.status = 'skipped';
        view.finishedAt = now();
      }
    }
  }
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
