import { createHash } from 'node:crypto';
import { currentModelFeedback } from '../../assets/model-feedback.mjs';
import { measuredGeometry } from '../../workflows/asset-cards.mjs';
import { saveGeneratedView, selectedModelViews } from '../../workflows/concept-views.mjs';
import { MODEL_VIEW_LABELS } from '../../shared/model-views.js';
import { stageModelReview } from '../../review/model-review.mjs';
import { inspectCharacterRig } from '../../capabilities/tools/model-production/character-rig.mjs';
import { isCharacterAsset, saveRigReport } from '../../review/character-rig.mjs';
import { artBrief } from './art-brief.mjs';
import { askModel } from '../../capabilities/models/gateway.mjs';
import { maxMediaWaitMs } from '../../capabilities/models/media-jobs.mjs';
import {
  makeConcept,
  makeModel,
  validateModel,
} from '../../capabilities/tools/model-production/tools.mjs';
import { problem } from '../../core/errors.mjs';
import { log } from '../../core/events.mjs';
import { PROVIDER_LIMIT } from '../../core/tool-policy.mjs';
import {
  addArtifact,
  artifactsFor,
  assetRow,
  completeWith,
  finishTask,
  getTask,
  labels,
  lastFile,
} from '../../core/task-state.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');

export class ModelProductionAgent {
  constructor(repo, env, mediaJobs, pollMs) {
    this.repo = repo;
    this.env = env;
    this.mediaJobs = mediaJobs;
    this.pollMs = pollMs;
  }

  async execute(p, t, change, signal, lease) {
    const a = assetRow(p, t),
      repo = this.repo,
      env = { ...this.env, modelSignal: AbortSignal.any([this.env.modelSignal, signal]) };
    switch (t.op) {
      case 'brief': {
        const brief = await artBrief(
          a,
          p,
          env,
          p.references.map((r) => repo.file(r.url)),
        );
        return completeWith((s, j) => {
          const url = repo.saveFile(Buffer.from(JSON.stringify(brief, null, 2)), 'application/json');
          addArtifact(s, j, 'brief', url, a.name + ' · 美术描述');
        });
      }
      case 'concept':
      case 'model':
        return this.media(p, t, change, signal, lease);
      case 'import': {
        const file = lastFile(p, 'model', a.id);
        if (!file) throw problem(422, '缺少已生成的模型文件。');
        const bytes = repo.file(file.url).bytes;
        const result = validateModel(bytes, a);
        if (!result.ok) return this.repair(p, t, result.issues, env);
        await measuredGeometry(repo, file.url);
        const rig = isCharacterAsset(a) ? await inspectCharacterRig(bytes) : null;
        return completeWith((project, task) => {
          if (rig) saveRigReport(project, assetRow(project, task), file.url, rig);
          stageModelReview(repo, project, task, file.url, result);
          if (rig && rig.status !== 'bound')
            getTask(project, 'review:' + a.id).error = '角色绑定需要处理：' + rig.reason;
        });
      }
      case 'review':
        return (s, j) => {
          j.status = 'blocked';
          j.error = '请美术检查当前候选模型，选择采用、返修或手改采用。';
        };
      default:
        throw problem(403, '未知模型制作任务。');
    }
  }
  async repair(p, t, issues, env) {
    const reason = issues.join('；').slice(0, 500);
    const outputs = artifactsFor(p, 'model', t.assetKey).filter(
      (f) => (f.reviewRound || 1) === (t.reviewRound || 1),
    );
    const signature = sha(reason);
    if (p.mode === 'local' || outputs.length >= PROVIDER_LIMIT || t.lastIssue === signature)
      throw problem(422, '模型校验未通过，已转人工：' + reason);
    const decision = await askModel(
      env,
      'art',
      '根据校验结果选择 model（按已确认的概念图与视角重新生成整件模型）或 human（交给美术）。reason 说明理由。需要的独立节点在同一 GLB 内实现。',
      { issues, asset: assetRow(p, t), attempt: outputs.length },
    );
    if (decision.step !== 'model') throw problem(422, '模型需要美术处理：' + reason);
    return (s, j) => {
      j.lastIssue = signature;
      for (const op of ['model', 'import']) {
        const n = getTask(s, op + ':' + t.assetKey);
        n.status = 'queued';
        n.repairs++;
        n.remote = null;
        n.requestKey = null;
        n.previousIssue = reason;
        n.nextAt = 0;
        n.beganPollingAt = null;
      }
      log(s, 'repair', '根据真实校验结果返回 ' + labels[decision.step] + '：' + reason, j.key);
    };
  }
  async media(p, t, change, signal, lease) {
    const a = assetRow(p, t),
      repo = this.repo,
      key = a.id;
    const isModel = t.op === 'model';
    const pinned = isModel && lease?.key && t.modelInput?.requestKey === lease.key ? t.modelInput : null;
    const briefFile = pinned ? p.artifacts.find(f => f.id === pinned.briefId) : lastFile(p, 'brief', key);
    if (!briefFile) throw problem(409, '缺少当前采用的美术描述。');
    const concept = lastFile(p, 'concept', key);
    if ((isModel && !pinned && !concept) || (t.viewAngle && concept?.id !== t.baseConceptId))
      throw problem(409, '主概念图已变更，请基于当前版本重新确认。');
    let views = [];
    if (isModel) {
      views = pinned ? pinned.views : selectedModelViews(p, a, concept);
      // The provider may return after a restart. Reuse the exact image order,
      // angle labels and brief that belonged to this submission.
      if (lease?.key && !pinned) {
        const saved = change((_, job) => {
          job.modelInput = { requestKey: lease.key, briefId: briefFile.id, views };
        });
        if (!saved) return;
      }
    }
    const inputViews = views.map(({artifactId, view}) => ({artifactId, view}));
    const inputArtifactIds = [briefFile.id, ...views.map(v => v.artifactId)];
    const outputs = (s, j, files) => {
      for (const f of files) {
        if (!f?.bytes?.length) throw problem(502, '生成服务没有返回可存储的文件。');
        const url = repo.saveFile(f.bytes, f.mime);
        if (t.viewAngle) saveGeneratedView(s, j, url);
        else {
          addArtifact(s, j, t.op, url, a.name + ' · ' + labels[t.op], {
            inputArtifactIds, reviewRound: j.reviewRound || 1,
            ...(isModel ? { generation: j.repairs + 1, inputViews } : {}),
          });
        }
      }
      finishTask(s, j);
    };
    if (p.mode === 'local') {
      if (t.viewAngle) throw problem(409, '本地演示可上传视角图，自动补画需要在接入生图服务的项目中执行。');
      let files;
      if (t.op === 'concept') files = [makeConcept(a, repo.file(p.references[0].url))];
      else files = [{ bytes: makeModel(a), mime: 'model/gltf-binary' }];
      return (s, j) => outputs(s, j, files);
    }
    if (Date.now() - t.beganPollingAt > maxMediaWaitMs)
      throw problem(409, '已达到本轮等待上限，保留原服务任务 ID。');
    const result = await this.mediaJobs.dispatch(p, t, lease, change, () => {
      const source = (url, role) => ({ url, role });
      let inputs;
      if (isModel) inputs = views.map(({url, view}) => ({
        url, role: 'concept', ...(views.length > 1 && {view}),
      }));
      else if (t.viewAngle) inputs = [source(concept.url, 'reference')];
      else inputs = p.references.map((r) => source(r.url, 'reference'));
      const brief = JSON.parse(repo.file(briefFile.url).bytes);
      const recent = currentModelFeedback(a).slice(-4);
      const instructions = [];
      if (t.viewAngle) {
        instructions.push('以第一张图为定稿主图，绘制同一完整资产的' + MODEL_VIEW_LABELS[t.viewAngle] +
          '视图。仅改变观察角度，保持造型、部件数量、比例、材质、颜色与角色姿势一致。输出一张独立图片。');
      } else {
        for (const r of recent) instructions.push((r.version ? '修改候选 v' + r.version : '制作中修改') + '：' + r.feedback);
      }
      if (t.artistFeedback && (t.viewAngle || !recent.some((r) => r.feedback === t.artistFeedback)))
        instructions.push(t.artistFeedback);
      const previousConcept = t.revisionBaseUrl || a.modelCandidate?.conceptUrl || concept?.url;
      if (t.op === 'concept' && !t.viewAngle && t.artistFeedback && previousConcept)
        inputs.push(source(previousConcept, 'concept'));
      return {
        stage: t.op,
        asset: {
          id: a.id,
          name: a.name,
          kind: a.kind,
          parts: a.parts,
          description: brief.description,
          styleVersion: p.styleVersion,
          repair: t.previousIssue || null,
          ...(t.artistFeedback
            ? { artistFeedback: t.artistFeedback, reviewedVersion: a.modelCandidate?.version }
            : {}),
        },
        inputs,
        instructions: instructions.join('\n') || undefined,
      };
    }, signal);
    if (!result) return;
    // Persist provider identity before inspecting outputs; manual retry will query the same job.
    if (result.id && !change((_, job) => { job.remote = { id: result.id, ...(result.status !== 'waiting' && { finished: true }) }; })) return;
    if (result.status === 'failed') {
      change((_, job) => { job.terminalFailure = true; });
      throw problem(422, '供应商已确认本次生成失败。重试将提交新的生成任务。' + (result.error || ''));
    }
    if (result.status === 'waiting')
      return (s, j) => {
        j.status = 'waiting';
        j.nextAt = Date.now() + this.pollMs;
        if (!t.remote?.id) log(s, 'waiting', '外部生成任务已登记，等待期间可继续地编。', j.key);
      };
    if (!result.files?.length) throw problem(502, '供应商任务缺少结果文件。');
    if (result.files.some(f => f.part !== undefined))
      throw problem(422, '供应商需返回完整资产的产物。');
    if (
      isModel
        ? result.files.length !== 1 || result.files[0].mime !== 'model/gltf-binary'
        : (t.viewAngle && result.files.length !== 1) || result.files.some((f) => !f.mime.startsWith('image/'))
    )
      throw problem(422, '供应商产物类型与当前阶段不符。');
    return (s, j) => outputs(s, j, result.files);
  }
}
