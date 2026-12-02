import { afterRigInspection, isCharacterAsset, requireRig } from '../review/character-rig.mjs';
import { problem } from '../core/errors.mjs';
import { log } from '../core/events.mjs';
import { addArtifact, artifactsFor, done, finishTask, getTask, labels, lastFile, recompute, task } from '../core/task-state.mjs';
import { checkedManualModel, diagnoseRevision, recordDecision, stageModelReview, supersedeModelArtifacts } from '../review/model-review.mjs';
import { imageUpload } from '../storage/files.mjs';

const stages = ['brief', 'concept', 'model', 'import', 'review'];
const revision = asset => asset.productionRevision ?? 0;

function checkedAsset(project, input, candidateVersion) {
  const asset = project.spec.assets.find(row => row.id === input.assetKey);
  if (asset?.match?.status !== 'new' || !getTask(project, 'brief:' + asset.id))
    throw problem(409, '该资产没有可接手的新模型制作任务。');
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0)
    throw problem(400, '请提供当前资产的制作版本 expectedRevision。');
  if (input.expectedRevision !== revision(asset))
    throw problem(409, '这款资产已有新操作，请重新读取后再提交。');
  if (candidateVersion !== undefined) {
    const candidate = asset.modelCandidate;
    if (input.action !== 'revise' || candidate?.version !== candidateVersion ||
        !['pending', 'approved', 'adopted'].includes(candidate.status))
      throw problem(409, '所选模型版本已更新，请重新选择。');
  } else if (input.action === 'pause' ? asset.productionPaused : !asset.productionPaused)
    throw problem(409, input.action === 'pause' ? '这款资产已经暂停。' : '请先暂停这款资产。');
  return asset;
}

function pause(project, asset) {
  // Older manual GLB approvals kept the upload only in output, while the last
  // model artifact still referred to the rejected candidate.
  if (asset.modelCandidate?.status === 'adopted' && asset.output?.url &&
      lastFile(project, 'model', asset.id)?.url !== asset.output.url) {
    addArtifact(project, getTask(project, 'model:' + asset.id), 'model', asset.output.url,
      asset.name + ' · 已采用的人工模型', { source: 'manual' });
  }
  asset.productionPaused = true;
  for (const t of project.tasks) {
    if ((t.assetKey === asset.id || t.op === 'check') && ['running', 'waiting'].includes(t.status)) {
      t.status = 'queued';
      t.nextAt = 0;
      t.beganPollingAt = null;
    }
  }
  log(project, 'manual', asset.name + ' 的制作已暂停。');
}

function validateBase(project, asset, input) {
  const { stage, baseArtifactId } = input;
  if (!['brief', 'concept', 'model'].includes(stage))
    throw problem(422, '请选择美术描述、概念图或模型。');
  const target = getTask(project, stage + ':' + asset.id);
  const base = lastFile(project, stage, asset.id);
  if (!base || base.id !== baseArtifactId || !done(target) || !target.deps.every(key => done(getTask(project, key))))
    throw problem(409, '所选产物尚未生成或已更新，请从当前有效产物继续。');
  return { target, base };
}

function resetTask(project, current, asset, options = {}) {
  const next = task(current.op, current.deps, asset);
  // Do not reuse an attempt number while a pre-pause request may still return.
  next.attempt = current.attempt;
  Object.assign(next, options);
  project.tasks[project.tasks.indexOf(current)] = next;
}

function reopen(project, asset, from, startAtStage, feedback = '') {
  const affected = stages.slice(stages.indexOf(from) + (startAtStage ? 0 : 1));
  const nextRound = (asset.modelCandidate?.version || 0) + 1;
  const conceptBase = feedback && lastFile(project, 'concept', asset.id)?.url;
  for (const op of affected) {
    resetTask(project, getTask(project, op + ':' + asset.id), asset, {
      reviewRound: nextRound,
      ...(feedback ? {artistFeedback: feedback} : {}),
      ...(op === 'concept' && conceptBase ? {revisionBaseUrl: conceptBase} : {}),
    });
  }
  supersedeModelArtifacts(project, asset.id, affected);
  if (asset.modelCandidate) asset.modelCandidate.status = 'superseded';
  delete asset.output;
  // Keep the actual placed model visible until its replacement is approved.
  // The new check must never accept a screenshot or a receipt for an old run.
  resetTask(project, getTask(project, 'place:' + asset.id), asset);
  resetTask(project, getTask(project, 'check'), null);
  if (project.scene && (project.reviewedVersion != null || project.witness)) project.scene.version++;
  project.witness = null;
  project.reviewedVersion = null;
  project.status = 'running';
}

export function reopenModelAfterConcept(project, asset) {
  reopen(project, asset, 'concept', false);
}

function adopt(repo, project, asset, input) {
  const { target, base } = validateBase(project, asset, input);
  let file, card, validation;
  if (input.stage === 'brief') {
    const description = typeof input.description === 'string' && input.description.trim();
    if (!description || description.length > 3000)
      throw problem(422, '请填写 1–3000 字的美术描述。');
    const brief = JSON.parse(repo.file(base.url).bytes);
    file = repo.saveFile(Buffer.from(JSON.stringify({ ...brief, description })), 'application/json');
  } else if (input.stage === 'model') {
    ({ card, validation } = checkedManualModel(repo, asset, input.assetId, input.assetVersion));
    requireRig(project, asset, card.url);
    file = card.url;
  } else {
    const image = imageUpload(input.image);
    file = repo.saveFile(image.bytes, image.mime);
  }
  reopen(project, asset, input.stage, false);
  asset.manualFeedbackBoundary = asset.modelReviewHistory?.length ?? 0;
  base.superseded = true;
  const extra = {
    source: 'manual', baseArtifactId: base.id, productionRevision: revision(asset) + 1,
  };
  addArtifact(project, target, input.stage, file, asset.name + ' · ' + labels[input.stage] + '（人工修改）', extra);
  if (card) {
    const imported = getTask(project, 'import:' + asset.id);
    stageModelReview(repo, project, imported, card.url, validation);
    finishTask(project, imported);
    asset.output = { id: card.id, version: card.version, url: card.url };
    recordDecision(asset, asset.modelCandidate, 'adopt', { output: asset.output });
    finishTask(project, getTask(project, 'review:' + asset.id));
  }
  log(project, 'manual', asset.name + ' 已采用手改版本，从下一步继续。', target.key, extra);
}

function revise(project, asset, input, diagnosis) {
  const target = getTask(project, diagnosis.stage + ':' + asset.id);
  if (!target || !target.deps.every(k => done(getTask(project, k))) ||
      (!target.attempt && !artifactsFor(project, diagnosis.stage, asset.id).length))
    throw problem(409, '该返工阶段尚未开始，请针对已生成内容提供反馈。');
  const candidate = asset.modelCandidate?.status === 'pending' ? asset.modelCandidate : null;
  recordDecision(asset, candidate, 'revise', {
    feedback: input.feedback.trim(), fromStage: diagnosis.stage, diagnosis,
    productionRevision: revision(asset),
  });
  reopen(project, asset, diagnosis.stage, true, input.feedback.trim());
  log(project, 'feedback', asset.name + ' 从' + labels[diagnosis.stage] + '返工：' + diagnosis.reason,
    target.key, { feedback: input.feedback.trim(), diagnosis });
}

export function takeOverModel(repo, id, input, env, { candidateVersion, onCommit } = {}) {
  if (!['pause', 'resume', 'adopt', 'revise'].includes(input.action))
    throw problem(422, '未知的模型制作操作。');
  const commit = diagnosis => repo.change(id, project => {
    const asset = checkedAsset(project, input, candidateVersion);
    switch (input.action) {
      case 'pause': pause(project, asset); break;
      case 'resume': log(project, 'manual', asset.name + ' 继续制作。'); break;
      case 'adopt': adopt(repo, project, asset, input); break;
      case 'revise':
        // Explicit candidate feedback can take over and reopen this exact version
        // in one transaction. Failed diagnosis or stale input leaves it running.
        if (!asset.productionPaused) pause(project, asset);
        revise(project, asset, input, diagnosis);
        break;
    }
    asset.productionRevision = revision(asset) + 1;
    asset.productionPaused = input.action === 'pause';
    recompute(project);
    onCommit?.(project);
  });
  if (input.action === 'adopt' && input.stage === 'model') {
    const p = repo.get(id);
    const asset = checkedAsset(p, input, candidateVersion);
    if (isCharacterAsset(asset)) {
      const { card } = checkedManualModel(repo, asset, input.assetId, input.assetVersion);
      return afterRigInspection(repo, p, asset, card.url, commit);
    }
  }
  if (input.action !== 'revise') return commit();
  const snapshot = repo.get(id);
  const asset = checkedAsset(snapshot, input, candidateVersion);
  const reviewed = asset.modelCandidate?.status === 'pending' ? asset : { ...asset, modelCandidate: null };
  const diagnosis = diagnoseRevision(repo, snapshot, reviewed, input, env);
  return diagnosis instanceof Promise ? diagnosis.then(commit) : commit(diagnosis);
}
