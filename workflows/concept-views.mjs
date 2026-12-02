import { problem } from '../core/errors.mjs';
import { log, newId, now } from '../core/events.mjs';
import { addArtifact, done, getTask, lastFile, recompute, task } from '../core/task-state.mjs';
import { MAX_MODEL_INPUT_IMAGES, MODEL_VIEW_LABELS } from '../shared/model-views.js';
import { isSceneAsset } from '../shared/scene-kind.js';
import { imageUpload } from '../storage/files.mjs';
import { reopenModelAfterConcept } from './model-takeover.mjs';

function assetView(project, asset, id) {
  return project.artifacts.find(file => file.kind === 'concept-view' && file.assetKey === asset.id && file.id === id);
}

export function selectedModelViews(project, asset, concept) {
  const set = asset.conceptViews;
  if (set && set.status !== 'automatic' && (set.status !== 'confirmed' || set.baseArtifactId !== concept.id))
    throw problem(409, '请先确认当前主图的建模视角。');
  const views = [{ artifactId: concept.id, url: concept.url, view: set?.primaryView ?? 'unknown' }];
  for (const id of set?.selected ?? []) {
    const file = assetView(project, asset, id);
    if (!file) throw problem(409, '补充视图文件已变化，请重新确认。');
    views.push({ artifactId: file.id, url: file.url, view: file.view });
  }
  return views;
}

function assignView(project, asset, view, id) {
  const selected = asset.conceptViews.selected;
  const index = selected.findIndex(key => assetView(project, asset, key)?.view === view);
  if (index >= 0) selected.splice(index, 1, ...(id ? [id] : []));
  else if (id) selected.push(id);
}

function recordView(project, asset, job, url, source) {
  const versions = project.artifacts.filter(file => file.assetKey === asset.id && file.kind === 'concept-view' &&
    file.baseArtifactId === job.baseConceptId && file.view === job.viewAngle);
  addArtifact(project, job, 'concept-view', url, asset.name + ' · ' + MODEL_VIEW_LABELS[job.viewAngle], {
    source, baseArtifactId: job.baseConceptId, view: job.viewAngle, version: versions.length + 1,
    inputArtifactIds: [job.baseConceptId], createdAt: now(),
    ...(job.artistFeedback && { feedback: job.artistFeedback }),
  });
  assignView(project, asset, job.viewAngle, project.artifacts.at(-1).id);
}

export function saveGeneratedView(project, job, url) {
  const asset = project.spec.assets.find(row => row.id === job.assetKey);
  const set = asset?.conceptViews;
  if (set?.baseArtifactId !== job.baseConceptId || set.status !== 'editing' ||
      lastFile(project, 'concept', asset.id)?.id !== job.baseConceptId)
    throw problem(409, '主图或采用的视角已更新。');
  recordView(project, asset, job, url, 'generated');
  set.revision++;
}

const inFlight = job => ['queued', 'running', 'waiting'].includes(job.status);

function unsettledViews(project, asset, angle) {
  return project.tasks.filter(job => job.viewAngle && job.assetKey === asset.id &&
    (!angle || job.viewAngle === angle) && !done(job));
}

function closePending(jobs) {
  for (const job of jobs) {
    job.status = 'skipped';
    job.finishedAt = now();
    job.error = null;
  }
}

export function editConceptViews(harness, id, input) {
  const { repo } = harness;
  const { action, assetKey, baseArtifactId, expectedRevision, view, artifactId } = input;
  const feedback = input.feedback ?? '';
  if (!['reserve', 'unreserve', 'begin', 'upload', 'generate', 'select', 'confirm', 'single'].includes(action))
    throw problem(422, '未知的建模视角操作。');
  const perAngle = ['upload', 'generate', 'select'].includes(action);
  if (perAngle && (!Object.hasOwn(MODEL_VIEW_LABELS, view) || view === 'unknown'))
    throw problem(422, '请选择明确的补图角度。');
  if (typeof feedback !== 'string' || feedback.length > 3000) throw problem(422, '修改意见最多 3000 字。');
  const upload = action === 'upload' ? imageUpload(input.image) : null;
  return repo.change(id, project => {
    const asset = project.spec.assets.find(row => row.id === assetKey);
    if (!asset || asset.match?.status === 'reuse' || isSceneAsset(asset))
      throw problem(422, '请选择需要建模的单项资产。');
    const concept = lastFile(project, 'concept', assetKey);
    const previous = asset.conceptViews;
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision !== (previous?.revision ?? 0))
      throw problem(409, '视角选择已更新，请刷新后再操作。');
    if (action === 'reserve' || action === 'unreserve') {
      if (concept || baseArtifactId) throw problem(409, '主图已生成，请在概念图详情选择建模视角。');
      asset.conceptViews = { status: action === 'reserve' ? 'reserved' : 'automatic',
        revision: expectedRevision + 1, baseArtifactId: null, primaryView: 'unknown', selected: [] };
      log(project, 'manual', asset.name + (action === 'reserve' ? ' · 主图生成后等待选择建模视角' : ' · 已取消等待视角'),
        'model:' + assetKey, { step: 'concept-views', assetKey, action, revision: expectedRevision + 1 });
      recompute(project);
      return;
    }
    if (!concept || concept.id !== baseArtifactId || !lastFile(project, 'brief', assetKey))
      throw problem(409, '请打开当前概念图重试。');
    const sameBase = previous?.baseArtifactId === concept.id;
    if (sameBase && previous.status === 'confirmed' && (input.primaryView ?? previous.primaryView) === previous.primaryView &&
        (action === 'confirm' || (action === 'single' && previous.selected.length === 0))) return;
    const editing = sameBase && previous.status === 'editing';
    const graph = getTask(project, 'model:' + asset.id);
    if (!editing && graph && project.status !== 'draft') {
      if (!done(getTask(project, 'concept:' + asset.id))) throw problem(409, '请等待当前主图制作结束。');
      // Reopen this asset's model, placement and final check. Attempt and asset
      // revision fences keep a late result from the previous run out of the project.
      if (graph.attempt || graph.requestKey || graph.status !== 'queued' || asset.output) {
        reopenModelAfterConcept(project, asset);
        asset.productionRevision = (asset.productionRevision ?? 0) + 1;
      }
    }
    const set = previous?.baseArtifactId === concept.id ? previous : {
      revision: previous?.revision ?? 0, baseArtifactId: concept.id, primaryView: 'unknown', selected: [],
    };
    asset.conceptViews = set;
    set.status = 'editing';
    if (perAngle) {
      if (action === 'generate' && (project.mode !== 'connected' ||
          !harness.mediaJobs.resolve('concept').configured))
        throw problem(409, '自动补图需要已配置概念图服务的联网项目；也可上传视图。');
      const jobs = unsettledViews(project, asset, view);
      const job = { ...task('concept', [], asset), key: 'view:' + newId(), viewAngle: view,
        baseConceptId: concept.id, label: asset.name + ' · 补充' + MODEL_VIEW_LABELS[view],
        ...(feedback.trim() && { artistFeedback: feedback.trim() }) };
      if (action === 'generate') {
        if (jobs.some(inFlight)) throw problem(409, '该角度正在生成，等待结果或上传替代图。');
        const retry = jobs.find(previous => previous.baseConceptId === concept.id && previous.requestKey && !previous.terminalFailure);
        if (retry) {
          if (feedback.trim() && feedback.trim() !== retry.artistFeedback)
            throw problem(409, '上次补图的供应商结果尚未确认，请先恢复该任务，或上传替代图。');
          Object.assign(retry, { status: 'queued', error: null, nextAt: 0, beganPollingAt: null });
        } else {
          closePending(jobs);
          project.tasks.push(job);
        }
      } else {
        closePending(jobs);
        if (upload) recordView(project, asset, job, repo.saveFile(upload.bytes, upload.mime), 'manual');
        else {
          if (artifactId !== null && assetView(project, asset, artifactId)?.view !== view)
            throw problem(422, '请选择本资产对应角度的历史图。');
          assignView(project, asset, view, artifactId);
        }
      }
    } else if (action === 'single' || action === 'confirm') {
      if (action === 'single') {
        closePending(unsettledViews(project, asset));
        set.selected = [];
      } else if (unsettledViews(project, asset).some(inFlight)) throw problem(409, '请等待补图结束，或明确选择仅用主图。');
      const limit = project.mode === 'local' ? MAX_MODEL_INPUT_IMAGES : harness.modelSettings.resolve('model').maxInputImages ?? 1;
      if (set.selected.length + 1 > limit)
        throw problem(422, '当前建模服务最多支持 ' + limit + ' 张图片，请减少选图或更换服务。');
      const primary = input.primaryView ?? set.primaryView;
      if (!Object.hasOwn(MODEL_VIEW_LABELS, primary) ||
          set.selected.some(key => assetView(project, asset, key)?.view === primary))
        throw problem(422, '主图角度无效或与已选视角重复。');
      set.primaryView = primary;
      set.status = 'confirmed';
    }
    set.revision++;
    const message = ({ begin:'开始选择建模视角', upload:'已上传补充视图', generate:'已请求生成补充视图',
      select:'已更新选用的视图', confirm:'已确认建模输入', single:'已确认仅用主图建模' })[action];
    log(project, 'manual', asset.name + ' · ' + message, 'model:' + asset.id,
      { step: 'concept-views', action, assetKey, baseArtifactId, view, selected: [...set.selected], revision: set.revision });
    recompute(project);
  });
}
