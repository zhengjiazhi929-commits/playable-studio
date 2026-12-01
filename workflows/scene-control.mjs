import { createHash } from 'node:crypto';
import { localFeedbackPatch } from '../agents/level-design/local-feedback.mjs';
import { sceneItemsFor } from '../agents/planning/parse-spec.mjs';
import { problem } from '../core/errors.mjs';
import { log, now } from '../core/events.mjs';
import { done, getTask, hasSceneClaim, recompute, task } from '../core/task-state.mjs';
import { sceneEditScope } from '../core/tool-policy.mjs';

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function keyFor(input) {
  if (input.requestId === undefined) return null;
  if (typeof input.requestId !== 'string' || !input.requestId.trim() || input.requestId.length > 200)
    throw problem(400, 'requestId 需为 1–200 字的请求标识。');
  return input.requestId;
}

export function controlState(p) {
  return p.sceneControl ??= { state: 'running', paused: false, revision: 0 };
}

export function priorControl(p, input) {
  const key = keyFor(input);
  if (!key) return false;
  const prior = p.sceneControl?.requests?.find(row => row.key === key);
  if (prior && prior.signature !== controlSignature(input))
    throw problem(409, '该请求标识已用于不同的地编操作。');
  return Boolean(prior);
}

function controlSignature({ action, version, expectedRevision }) {
  return digest([action, version, expectedRevision]);
}

export function validateControl(p, input) {
  if (input.expectedRevision !== undefined && input.expectedRevision !== (p.sceneControl?.revision ?? 0))
    throw problem(409, '地编接管状态已更新，请读取最新项目。');
  if (input.version !== undefined && input.version !== (p.scene?.version ?? null))
    throw problem(409, '工作台场景版本已更新，请读取最新项目。');
}

export function rememberControl(p, input) {
  const key = keyFor(input);
  if (key) (controlState(p).requests ??= []).push({ key, signature: controlSignature(input) });
}

export function finishPause(p) {
  if (p.sceneControl?.state !== 'pausing' || hasSceneClaim(p)) return;
  p.sceneControl.state = 'paused';
  p.sceneControl.pausedAt = now();
  log(p, 'manual', '地编已暂停，可以在当前场景上手调。');
  recompute(p);
}

export function initialNotes(p, rows) {
  return [...new Set([...(p.spec.sceneNotes || []), ...rows.map(row => row.feedback)])];
}

export function enqueueFeedback(repo, id, input, usesEditor) {
  const feedback = typeof input.feedback === 'string' && input.feedback.trim();
  if (!feedback || input.feedback.length > 3000) throw problem(400, '请提供 1–3000 字的美术反馈。');
  const explicitKey = keyFor(input);
  const scope = {};
  for (const key of ['editableIds', 'lockedIds', 'allowCamera', 'allowLight', 'operations'])
    if (input[key] !== undefined) scope[key] = input[key];
  const hasScope = Object.keys(scope).length > 0;
  const signature = digest([feedback, input.version, scope]);
  return repo.change(id, p => {
    const key = explicitKey || signature;
    const prior = p.sceneFeedback?.find(row => row.id === key);
    if (prior) {
      if (prior.signature !== signature) throw problem(409, '该请求标识已用于不同的场景反馈。');
      return;
    }
    if (p.scene && input.version !== p.scene.version) throw problem(409, '请提供当前场景版本。');
    if (!p.scene && input.version != null && input.version !== 0) throw problem(409, '场景尚未生成。');
    const layout = getTask(p, 'layout');
    const initial = !p.scene && !p.pendingSceneEdit && layout?.status !== 'running' && !hasScope;
    const row = { id: key, signature, feedback, ...scope, target: initial ? 'initial' : 'scene',
      status: 'queued', version: p.scene?.version ?? null, receivedAt: now() };
    if (!initial) {
      const objects = p.scene?.objects || sceneItemsFor(p.spec).flatMap(item => item.instanceIds.map(id => ({ id })));
      // Instructions submitted while the very first layout was in flight still
      // carry initial-layout authority. Once visible, every edit needs its scope.
      if (!p.scene && !hasScope) {
        row.editableIds = objects.map(o => o.id);
        row.allowCamera = true;
        row.allowLight = true;
      }
      const permissions = sceneEditScope(objects, { ...row, mode: 'feedback' });
      row.operations = permissions.operations;
      if (usesEditor(p) || !p.scene || localFeedbackPatch(p.scene, feedback, permissions.ids)) {
        const item = task('feedback', ['layout']);
        item.key += ':' + digest(key);
        item.feedbackId = key;
        row.taskKey = item.key;
        p.tasks.push(item);
      } else row.status = 'manual';
    }
    (p.sceneFeedback ??= []).push(row);
    if (initial) p.spec.sceneNotes = initialNotes(p, [row]);
    if (p.status === 'complete') p.status = 'running';
    log(p, 'feedback', initial ? '已将初版布局意见记入场景要求。' : '已收到场景调整意见。', row.taskKey,
      { feedback, feedbackId: key });
    recompute(p);
  });
}

export function appliedFeedback(p, row) {
  row.status = 'applied';
  row.resultVersion = p.scene.version;
  row.appliedAt = now();
  delete row.error;
  const check = getTask(p, 'check');
  if (done(check) || ['blocked', 'failed'].includes(check?.status)) {
    check.status = 'queued';
    check.error = null;
  }
  log(p, 'feedback', '已按美术反馈更新场景 v' + p.scene.version + '。', row.taskKey,
    { feedbackId: row.id, feedback: row.feedback });
}
