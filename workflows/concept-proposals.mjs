import { createHash } from 'node:crypto';
import { problem } from '../core/errors.mjs';
import { log, newId, now } from '../core/events.mjs';
import { addArtifact, lastFile } from '../core/task-state.mjs';
import { imageUpload } from '../storage/files.mjs';

export function editConceptProposal(repo, id, input) {
  const { action, assetKey, baseArtifactId, requestId } = input;
  if (!['feedback', 'upload', 'restore'].includes(action))
    throw problem(422, '请选择提交反馈、上传手改图或恢复历史版本。');
  if (!assetKey || typeof assetKey !== 'string' || !baseArtifactId || typeof baseArtifactId !== 'string')
    throw problem(400, '请提供资产及当前概念图的标识。');
  if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 200)
    throw problem(400, '请提供 1–200 字的请求标识。');
  const feedback = input.feedback === undefined ? '' : input.feedback;
  if (typeof feedback !== 'string' || feedback.trim().length > 3000 || (action === 'feedback' && !feedback.trim()))
    throw problem(422, '请填写不超过 3000 字的修改意见。');
  const note = feedback.trim();
  const fromArtifactId = action === 'restore' ? input.fromArtifactId : null;
  if (action === 'restore' && (typeof fromArtifactId !== 'string' || !fromArtifactId))
    throw problem(400, '请选择想要恢复的历史概念图。');
  const image = action === 'upload' ? imageUpload(input.image) : null;
  const imageHash = image && createHash('sha256').update(image.bytes).digest('hex');
  const signature = createHash('sha256').update(JSON.stringify([
    assetKey, action, baseArtifactId, note, fromArtifactId, image?.mime, imageHash,
  ])).digest('hex');

  const changed = repo.change(id, project => {
    const asset = project.spec?.assets.find(row => row.id === assetKey);
    const brief = lastFile(project, 'brief', assetKey);
    const base = lastFile(project, 'concept', assetKey);
    if (!asset || !base || !brief || base.id !== baseArtifactId)
      throw problem(409, '当前概念图或美术描述已发生变化，请重新打开资产。');
    const history = project.artifacts.filter(f => f.kind === 'concept' && f.assetKey === assetKey);
    const baseVersion = base.version ?? history.indexOf(base) + 1;
    const taskKey = 'concept:' + assetKey;
    const createdAt = now();
    const detail = { step:'concept-proposal', action, assetKey, requestId, signature, baseArtifactId, baseVersion };
    if (action === 'feedback') {
      const feedbackId = newId();
      (project.conceptProposalFeedback ??= []).push({
        id:feedbackId, assetKey, baseArtifactId, baseVersion, briefArtifactId:brief.id,
        feedback:note, status:'pending', requestId, createdAt,
      });
      log(project, 'feedback', asset.name + '概念图 v' + baseVersion + ' 的修改意见已保存，待处理。', taskKey,
        { ...detail, feedbackId, feedback:note });
      return;
    }

    const restored = action === 'restore' && history.find(f => f.id === fromArtifactId && f.id !== base.id);
    if (action === 'restore' && !restored) throw problem(422, '请选择本资产的历史概念图。');
    const url = restored ? restored.url : repo.saveFile(image.bytes, image.mime);
    const version = history.reduce((max, f, index) => Math.max(max, f.version ?? index + 1), history.length) + 1;
    const inputArtifactIds = [brief.id, base.id];
    if (restored) inputArtifactIds.push(restored.id);
    addArtifact(project, { key:taskKey, assetKey }, 'concept', url, asset.name + ' · 2D 概念图', {
      source:'manual', version, proposalAction:action, baseArtifactId, inputArtifactIds, briefArtifactId:brief.id,
      ...(restored && {fromArtifactId:restored.id}), ...(note && {feedback:note}),
      requestId, createdAt, reviewStatus:'pending',
    });
    const result = project.artifacts.at(-1);
    const message = restored ? '已从历史图创建 v' : '已上传手改图 v';
    log(project, 'manual', asset.name + '概念图' + message + version + '。', taskKey, {
      ...detail, artifactId:result.id, version, ...(restored && {fromArtifactId:restored.id}), ...(note && {feedback:note}),
    });
  }, project => {
    if (project.status !== 'draft') throw problem(409, '该操作只用于草稿项目的概念图。');
    // The receipt check and the edit both run inside Repository.change's write transaction.
    const prior = project.events.find(e => e.step === 'concept-proposal' && e.requestId === requestId);
    if (prior && prior.signature !== signature) throw problem(409, '该请求标识已用于不同的概念图操作。');
    return !prior;
  });
  return changed ?? repo.get(id);
}
