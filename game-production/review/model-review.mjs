import { getAssetVersion } from '../assets/catalog.mjs';
import { validateModel } from '../capabilities/tools/model-production/tools.mjs';
import { addArtifact, assetRow, getTask, lastFile } from '../core/task-state.mjs';
import { problem } from '../core/errors.mjs';
import { log, now } from '../core/events.mjs';
import { lacksAppearanceApproval } from '../assets/asset-requirements.mjs';

export function checkedManualModel(repo, row, assetId, version) {
  const card = getAssetVersion(repo, assetId, version);
  if (card.source !== 'upload') throw problem(422, '请选择美术人员上传的模型版本。');
  const validation = validateModel(repo.file(card.url).bytes, row);
  if (!validation.ok) throw problem(422, '人工模型仍有待修复项：' + validation.issues.join('；'));
  return { card, validation };
}

export function stageModelReview(repo, project, task, modelUrl, validation) {
  const asset = assetRow(project, task);
  const catalogId = project.id + '-' + asset.id;
  const lastPublished = repo.cards().find((c) => c.id === catalogId)?.version || 0;
  const version = Math.max(lastPublished, asset.modelCandidate?.version || 0) + 1;
  const validationUrl = repo.saveFile(
    Buffer.from(JSON.stringify(validation, null, 2)),
    'application/json',
  );
  addArtifact(project, task, 'validation', validationUrl, asset.name + ' · GLB 校验记录', { version });
  asset.modelCandidate = {
    version,
    url: modelUrl,
    conceptUrl: lastFile(project, 'concept', asset.id)?.url,
    validationUrl,
    styleVersion: project.styleVersion,
    createdAt: now(),
    status: 'pending',
  };
  const gate = getTask(project, 'review:' + asset.id);
  gate.status = 'blocked';
  gate.error = '模型结构已通过，请美术查看候选 v' + version + ' 的外观。';
  log(project, 'model-review', asset.name + ' · ' + gate.error, gate.key);
}

const stages = ['concept', 'segment', 'model'];

// The artist may select a stage explicitly. Ambiguous visual feedback restarts
// from the concept, so the same wording reaches all dependent media tools.
export function revisionStart(input, asset) {
  if (typeof input.feedback !== 'string' || !input.feedback.trim() || input.feedback.length > 3000)
    throw problem(422, '请填写 1–3000 字的模型修改意见。');
  if (input.fromStage != null && !stages.includes(input.fromStage))
    throw problem(422, '返修起点须为 concept、segment 或 model。');
  let stage = input.fromStage;
  if (!stage) {
    if (/分件|切分|拆分|抠图|掩[码膜]|mask|segment/i.test(input.feedback)) stage = 'segment';
    else if (/网格|面数|法线|转轴|铰链|枢轴|金属度|粗糙度|着色器|mesh|pivot|shader/i.test(input.feedback))
      stage = 'model';
    else stage = 'concept';
  }
  return stage === 'segment' && asset.parts.length === 1 ? 'model' : stage;
}

export function recordDecision(asset, candidate, decision, details = {}) {
  const entry = { ...candidate, decision, decidedAt: now(), ...details };
  (asset.modelReviewHistory ??= []).push(entry);
  asset.modelCandidate = {
    ...candidate,
    status: {
      approve: 'approved',
      adopt: 'adopted',
      revise: 'revision_requested',
    }[decision],
  };
  return entry;
}

export function queueModelRevision(project, asset, candidate, feedback, fromStage) {
  const downstream = stages.slice(stages.indexOf(fromStage)).concat('import', 'review');
  for (const op of downstream) {
    const t = project.tasks.find((t) => t.key === op + ':' + asset.id);
    Object.assign(t, {
      status: 'queued',
      error: null,
      finishedAt: null,
      remote: null,
      requestKey: null,
      lastIssue: null,
      previousIssue: null,
      terminalFailure: false,
      nextAt: 0,
      beganPollingAt: null,
      repairs: 0,
      reviewRound: candidate.version + 1,
      artistFeedback: feedback,
    });
  }
}

// Previously delivered versions have immutable human approval receipts; keep
// their exact model bindings available when artists continue editing a scene.
export function needsReuseDecision(project, asset, card, repo) {
  const match = asset.match;
  if (
    !card ||
    match?.status !== 'reuse' ||
    match.manual ||
    match.id !== card.id ||
    match.version !== card.version ||
    !lacksAppearanceApproval(card)
  )
    return false;
  return !repo.approvals(project.id).some((receipt) => {
    if (!receipt.legacy) return false;
    const snapshot = JSON.parse(repo.file(receipt.sceneUrl).bytes);
    return snapshot.objects.some(
      (o) =>
        o.assetKey === asset.id && o.modelUrl === card.url && o.assetVersion === card.id + '@' + card.version,
    );
  });
}

// Releases before the model review gate published v1 during technical import.
// Keep those immutable catalog entries for existing references. Re-import their
// original bytes as a new candidate in each unfinished originating project.
export function migrateLegacyModelReviews(project, repo) {
  if (project.status === 'complete') return;
  const byKey = new Map(project.tasks.map((t) => [t.key, t]));
  const cards = repo.cards();
  const reopened = new Set();
  function queue(key) {
    Object.assign(byKey.get(key), { status: 'queued', error: null, finishedAt: null });
  }
  for (const asset of project.spec.assets) {
    if (asset.match?.status === 'reuse') {
      const selected = asset.output || asset.match;
      const card = cards.find((c) => c.id === selected.id && c.version === selected.version);
      if (!needsReuseDecision(project, asset, card, repo)) continue;
      delete asset.match;
      delete asset.output;
      queue('match:' + asset.id);
      queue('place:' + asset.id);
      reopened.add(asset.id);
      log(
        project,
        'model-review',
        asset.name + ' 在旧流程中自动选用了未获美术确认的模型，已重新开启检索。',
        'match:' + asset.id,
      );
      continue;
    }
    if (asset.match?.status !== 'new' || !asset.output || asset.modelCandidate) continue;
    const prior = asset.output;
    const card = cards.find((c) => c.id === prior.id && c.version === prior.version);
    const review = byKey.get('review:' + asset.id);
    if (!review) continue;
    if (card?.source === 'upload' || card?.approval) {
      review.status = 'done';
      continue;
    }
    // A manually selected external version also needs provenance before it
    // can be adopted. Route it to import using the saved bytes.
    if (
      !project.artifacts.some((f) => f.kind === 'model' && f.assetKey === asset.id && f.url === prior.url)
    ) {
      project.artifacts.push({
        id: 'legacy-model-' + asset.id,
        kind: 'model',
        assetKey: asset.id,
        url: prior.url,
        label: asset.name + ' · 历史模型文件',
      });
    }
    delete asset.output;
    queue('import:' + asset.id);
    queue(review.key);
    queue('place:' + asset.id);
    reopened.add(asset.id);
    log(project, 'model-review', asset.name + ' 的历史版本只有技术校验，已恢复美术验收。', review.key);
  }
  if (!reopened.size) return;
  queue('check');
  if (project.scene) {
    for (const obj of project.scene.objects) {
      if (reopened.has(obj.assetKey)) {
        obj.modelUrl = null;
        obj.assetVersion = null;
      }
    }
    // Bump even if the old project had not replaced a slot yet. No witness
    // from before the migration may be accepted for subsequent placement.
    project.scene.version++;
  }
  project.witness = null;
  project.reviewedVersion = null;
}
