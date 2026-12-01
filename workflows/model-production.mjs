import { afterRigInspection, isCharacterAsset, requireRig } from '../review/character-rig.mjs';
import { LABELS } from '../agents/planning/parse-spec.mjs';
import { problem } from '../core/errors.mjs';
import { log, now } from '../core/events.mjs';
import { addArtifact, done, finishTask, getTask, recompute } from '../core/task-state.mjs';
import { checkedManualModel, recordDecision, diagnoseRevision, queueModelRevision } from '../review/model-review.mjs';

export function addModelTasks(ensure, asset, after) {
  let dependency = after;
  for (const stage of ['brief', 'concept', 'model', 'import', 'review']) {
    dependency = ensure(stage, [dependency], asset).key;
  }
  return dependency;
}

// Preserve delivered models and their audit trail. An interrupted legacy render
// that actually used split images must never be adopted as a whole-image run.
export function migrateWholeAssetTasks(project) {
  const retired = project.tasks.filter(t => t.op === 'segment');
  if (!retired.length) return;
  for (const split of retired) {
    const model = getTask(project, 'model:' + split.assetKey);
    if (!model) continue;
    model.deps = ['concept:' + split.assetKey];
    const multipart = project.spec.assets.find(asset => asset.id === split.assetKey)?.parts?.length > 1;
    if (!multipart || done(model) || !(model.requestKey || model.remote?.id)) continue;
    Object.assign(model, {
      status: 'blocked', error: '旧模型任务使用了部件图。点击重试即可按资产整张概念图生成新模型。',
      // Supersede the original supplier idempotency key, including ambiguous POSTs.
      remote: null, mediaRoute: null, requestKey: null, repairs: (model.repairs || 0) + 1,
      terminalFailure: false, nextAt: 0, beganPollingAt: null,
    });
  }
  project.tasks = project.tasks.filter(t => t.op !== 'segment');
}

function pendingReview(p, input) {
  const row = p.spec.assets.find(a => a.id === input.assetKey);
  const candidate = row?.modelCandidate;
  const review = getTask(p, 'review:' + input.assetKey);
  if (!candidate || !review || candidate.version !== input.version)
    throw problem(409, '候选模型已变化，请打开当前版本再处理。');
  if (!['approve', 'revise', 'adopt'].includes(input.decision))
    throw problem(422, '请选择采用、反馈返修或手改采用。');
  if (row.productionPaused || candidate.status !== 'pending' || review.status !== 'blocked')
    throw problem(409, '该候选模型已暂停或已处理。');
  return { row, candidate, review };
}

export function reviewModel(repo, id, input, env, { onCommit } = {}) {
  const snapshot = repo.get(id);
  const { row: initial } = pendingReview(snapshot, input);
  const expected = initial.productionRevision ?? 0;
  const commit = diagnosis => repo.change(id, p => {
    const { row, candidate, review } = pendingReview(p, input);
    if ((row.productionRevision ?? 0) !== expected)
      throw problem(409, '资产在分析反馈期间已有新操作，请检查后重试。');
    row.productionRevision = expected + 1;
    if (input.decision === 'revise') {
      const stage = diagnosis.stage;
      const feedback = input.feedback.trim();
      recordDecision(row, candidate, 'revise', { feedback, fromStage: stage, diagnosis });
      queueModelRevision(p, row, candidate, feedback, stage);
      log(p, 'feedback', row.name + ' v' + candidate.version + ' 由美术退回：' + diagnosis.reason, review.key, { feedback, diagnosis });
    } else {
      let selected, manualValidationUrl;
      if (input.decision === 'adopt') {
        const { card, validation } = checkedManualModel(repo, row, input.assetId, input.assetVersion);
        requireRig(p, row, card.url);
        selected = card;
        manualValidationUrl = repo.saveFile(Buffer.from(JSON.stringify(validation)), 'application/json');
        addArtifact(p, review, 'validation', manualValidationUrl, '手调模型核对记录');
      } else {
        requireRig(p, row, candidate.url);
        const validation = JSON.parse(repo.file(candidate.validationUrl).bytes);
        const reviewedAt = now();
        const revisions = (row.modelReviewHistory || []).filter((r) => r.decision === 'revise');
        // Once an artist changes the brief, the original text no longer proves
        // the final model's colour or use. Keep feedback as history only.
        const changed = revisions.length > 0 || p.artifacts.some(f => f.assetKey === row.id && f.source === 'manual');
        const features = changed
          ? { description: row.name, revisionNotes: revisions.map((r) => r.feedback) }
          : { description: row.description, requirements: row.requirements };
        selected = {
          id: p.id + '-' + row.id,
          version: candidate.version,
          name: row.name,
          kind: row.kind,
          ...features,
          styleVersion: candidate.styleVersion,
          parts: row.parts,
          tags: LABELS.get(row.kind)?.tags || [row.name],
          url: candidate.url,
          previewUrl: candidate.conceptUrl,
          source: p.mode === 'local' ? 'fixture' : 'generated',
          evidence: validation.evidence,
          approval: {
            projectId: p.id,
            assetKey: row.id,
            candidateVersion: candidate.version,
            reviewedAt,
            featureEvidence: changed ? 'unverified-after-revision' : 'reviewed-brief',
          },
        };
        if (repo.cards().some((c) => c.id === selected.id && c.version === selected.version))
          throw problem(409, '该模型版本已发布，请重新加载。');
        repo.putCard(selected);
      }
      row.output = { id: selected.id, version: selected.version, url: selected.url };
      recordDecision(row, candidate, input.decision, {
        output: row.output,
        ...(manualValidationUrl ? { manualValidationUrl } : {}),
      });
      finishTask(p, review);
      log(
        p,
        'manual',
        row.name + (input.decision === 'adopt' ? ' 已采用手动调整后的模型。' : ' 外观已获美术确认。'),
        review.key,
      );
    }
    recompute(p);
    onCommit?.(p);
  });
  if (input.decision !== 'revise') {
    if (!isCharacterAsset(initial)) return commit();
    const url = input.decision === 'adopt' ? checkedManualModel(repo, initial, input.assetId, input.assetVersion).card.url : initial.modelCandidate.url;
    return afterRigInspection(repo, snapshot, initial, url, commit);
  }
  const diagnosis = diagnoseRevision(repo, snapshot, initial, input, env);
  return diagnosis instanceof Promise ? diagnosis.then(commit) : commit(diagnosis);
}

export function replaceFailedAsset(repo, id, input) {
  const commit = () => repo.change(id, (p) => {
    const row = p.spec.assets.find((a) => a.id === input.assetKey);
    const tasks = p.tasks.filter((t) => t.role === 'art' && t.assetKey === input.assetKey);
    if (
      !row || row.productionPaused ||
      !tasks.some((t) => t.op !== 'review' && ['blocked', 'failed'].includes(t.status)) ||
      tasks.some((t) => ['running', 'waiting'].includes(t.status))
    )
      throw problem(409, '仅可接手已经停止的模型制作任务。');
    const { card, validation } = checkedManualModel(repo, row, input.assetId, input.version);
    requireRig(p, row, card.url);
    for (const t of tasks)
      if (!done(t)) {
        t.status = 'skipped';
        t.finishedAt = now();
        t.error = null;
      }
    row.output = { id: card.id, version: card.version, url: card.url };
    row.productionRevision = (row.productionRevision ?? 0) + 1;
    const checked = getTask(p, 'import:' + row.id);
    const prior = row.modelCandidate;
    const candidate = {
      version: (prior?.version || 0) + 1,
      url: card.url,
      styleVersion: p.styleVersion,
      createdAt: now(),
    };
    candidate.validationUrl = repo.saveFile(Buffer.from(JSON.stringify(validation)), 'application/json');
    addArtifact(p, checked, 'validation', candidate.validationUrl, '人工补交模型核对记录');
    recordDecision(row, candidate, 'adopt', { output: row.output });
    log(p, 'manual', row.name + ' 已使用人工上传的模型，恢复下游场景任务。', checked.key);
    recompute(p);
  });
  const p = repo.get(id);
  const asset = p.spec.assets.find(a => a.id === input.assetKey);
  if (!isCharacterAsset(asset)) return commit();
  const { card } = checkedManualModel(repo, asset, input.assetId, input.version);
  return afterRigInspection(repo, p, asset, card.url, commit);
}
