import { createHash } from 'node:crypto';
import { currentModelFeedback } from '../../assets/model-feedback.mjs';
import { stageModelReview } from '../../review/model-review.mjs';
import { artBrief } from './art-brief.mjs';
import { askModel } from '../../capabilities/models/gateway.mjs';
import {
  makeConcept,
  makeParts,
  makePartImage,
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
  constructor(repo, env, provider, pollMs) {
    this.repo = repo;
    this.env = env;
    this.provider = provider;
    this.pollMs = pollMs;
  }

  async execute(p, t, change, signal) {
    const a = assetRow(p, t),
      repo = this.repo,
      env = this.env;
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
      case 'segment':
      case 'model':
        return this.media(p, t, change, signal);
      case 'import': {
        const file = lastFile(p, 'model', a.id);
        if (!file) throw problem(422, '缺少已生成的模型文件。');
        const result = validateModel(repo.file(file.url).bytes, a);
        if (!result.ok) return this.repair(p, t, result.issues);
        return completeWith((project, task) => stageModelReview(repo, project, task, file.url, result));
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
  async repair(p, t, issues) {
    const reason = issues.join('；').slice(0, 500);
    const outputs = artifactsFor(p, 'model', t.assetKey).filter(
      (f) => (f.reviewRound || 1) === (t.reviewRound || 1),
    );
    const signature = sha(reason);
    if (p.mode === 'local' || outputs.length >= PROVIDER_LIMIT || t.lastIssue === signature)
      throw problem(422, '模型校验未通过，已转人工：' + reason);
    const decision = await askModel(
      this.env,
      'art',
      '根据校验结果选择有限返修步骤。输出 step 为 model、segment 或 human；reason 解释。仅分件缺失且有独立部件要求才选择 segment。',
      { issues, asset: assetRow(p, t), attempt: outputs.length },
    );
    if (!['model', 'segment'].includes(decision.step)) throw problem(422, '模型需要美术处理：' + reason);
    return (s, j) => {
      const steps = decision.step === 'segment' ? ['segment', 'model', 'import'] : ['model', 'import'];
      j.lastIssue = signature;
      for (const op of steps) {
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
  async media(p, t, change, signal) {
    const a = assetRow(p, t),
      repo = this.repo,
      key = a.id;
    if (t.op === 'segment' && a.parts.length === 1)
      return (s, j) => {
        j.status = 'skipped';
        log(s, 'skip', '整体道具跳过拆分。', j.key);
      };
    const briefFile = lastFile(p, 'brief', key);
    if (!briefFile) throw problem(409, '缺少当前采用的美术描述。');
    const concept = lastFile(p, 'concept', key);
    let visualInputs = [];
    if (t.op !== 'concept') {
      if (!concept) throw problem(409, '缺少当前采用的概念图。');
      visualInputs = [concept];
      if (t.op === 'model' && a.parts.length > 1) {
        const byPart = new Map(artifactsFor(p, 'segment', key).map(file => [file.part, file]));
        visualInputs = a.parts.map(part => {
          const file = byPart.get(part);
          if (!file) throw problem(409, '缺少当前采用的分件图：' + part);
          return file;
        });
      }
    }
    const inputArtifactIds = [briefFile.id, ...visualInputs.map(file => file.id)];
    const outputs = (s, j, files) => {
      for (const f of files) {
        if (!f?.bytes?.length) throw problem(502, '生成服务没有返回可存储的文件。');
        const url = repo.saveFile(f.bytes, f.mime);
        addArtifact(s, j, t.op, url, a.name + ' · ' + labels[t.op] + (f.part ? ' · ' + f.part : ''), {
          part: f.part,
          inputArtifactIds,
          reviewRound: j.reviewRound || 1,
          ...(t.op === 'model' ? { generation: j.repairs + 1 } : {}),
        });
      }
      finishTask(s, j);
    };
    if (p.mode === 'local') {
      let files;
      if (t.op === 'concept') files = [makeConcept(a, repo.file(p.references[0].url))];
      else if (t.op === 'segment') files = a.parts.map((part) => ({ ...makePartImage(a, part), part }));
      else files = [{ bytes: makeModel(a, makeParts(a)), mime: 'model/gltf-binary' }];
      return (s, j) => outputs(s, j, files);
    }
    if (!this.provider) throw problem(503, '图像／分件／图生 3D 服务未配置，任务已保留。');
    if (Date.now() - t.beganPollingAt > 25 * 60 * 1000)
      throw problem(409, '已达到本轮等待上限，保留原服务任务 ID。');
    let result;
    if (t.remote?.id) {
      result = await this.provider.poll(t.remote.id, { signal });
    } else {
      const source = (url, role, part) => ({ ...repo.file(url), role, part });
      const inputs = t.op === 'concept'
        ? p.references.map((r) => source(r.url, 'reference'))
        : visualInputs.map(f => source(f.url, f.kind === 'segment' ? 'part' : 'concept', f.part));
      const brief = JSON.parse(repo.file(briefFile.url).bytes);
      const round = t.reviewRound ? '/review-' + t.reviewRound : '';
      const revision = a.productionRevision ? '/revision-' + a.productionRevision : '';
      const requestKey = t.requestKey || sha(p.id + '/' + t.key + '/' + t.repairs + round + revision);
      if (!change((_, job) => { job.requestKey = requestKey; })) return;
      const recent = currentModelFeedback(a).slice(-4);
      const instructions = recent.map(r => (r.version ? '修改候选 v' + r.version : '制作中修改') + '：' + r.feedback);
      if (t.artistFeedback && !recent.some((r) => r.feedback === t.artistFeedback))
        instructions.push(t.artistFeedback);
      const previousConcept = t.revisionBaseUrl || a.modelCandidate?.conceptUrl || concept?.url;
      if (t.op === 'concept' && t.artistFeedback && previousConcept)
        inputs.push(source(previousConcept, 'concept'));
      result = await this.provider.submit({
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
        idempotencyKey: requestKey,
      }, { signal });
    }
    // Persist provider identity before inspecting outputs; manual retry will query the same job.
    if (result.id && !change((_, job) => { job.remote = { id: result.id }; })) return;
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
    if (
      t.op === 'model'
        ? result.files.length !== 1 || result.files[0].mime !== 'model/gltf-binary'
        : result.files.some((f) => !f.mime.startsWith('image/'))
    )
      throw problem(422, '供应商产物类型与当前阶段不符。');
    if (t.op === 'segment' && (result.files.length !== a.parts.length ||
        a.parts.some((n) => !result.files.some((f) => f.part === n))))
      throw problem(422, '拆分结果没有覆盖要求的全部部件。');
    return (s, j) => outputs(s, j, result.files);
  }
}
