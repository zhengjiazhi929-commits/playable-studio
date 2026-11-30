import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { problem, now, newId, log, imageUpload } from './db.mjs';
import { parseSpec, artBrief, LABELS, sceneItemsFor } from './spec.mjs';
import { askModel } from './gateway.mjs';
import { AssetSearch } from './search.mjs';
import { checkCandidate, matchAsset } from './planning.mjs';
import {
  makeReference,
  makeConcept,
  makeParts,
  makePartImage,
  makeModel,
  validateModel,
} from '../model-production/tools.mjs';
import { createArtProvider } from '../model-production/provider.mjs';
import { runSceneAgent, verifyEngineRevision } from './scene-agent.mjs';
import { auditScene, stageWitness, sealApproval } from './scene-acceptance.mjs';
import { planScene, patchScene, replaceAppearance, layoutConflicts } from '../scene/tools.mjs';
import {
  recordDecision,
  revisionStart,
  queueModelRevision,
  migrateLegacyModelReviews,
} from './model-review.mjs';

const styleSkill = readFileSync(new URL('style-skill.md', import.meta.url), 'utf8');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const roles = {
  parse: 'main',
  match: 'main',
  layout: 'scene',
  brief: 'art',
  concept: 'art',
  segment: 'art',
  model: 'art',
  import: 'art',
  review: 'art',
  place: 'scene',
  check: 'scene',
};
const labels = {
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
const done = (t) => ['done', 'skipped'].includes(t?.status);
const task = (op, deps = [], asset = null) => ({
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
const assetRow = (p, t) => p.spec.assets.find((a) => a.id === t.assetKey);
const getTask = (p, k) => p.tasks.find((t) => t.key === k);
const artifactsFor = (p, kind, key) => p.artifacts.filter((a) => a.kind === kind && a.assetKey === key);
const lastFile = (p, kind, key) => artifactsFor(p, kind, key).at(-1);
const PROVIDER_LIMIT = 3;
function recompute(p) {
  if (['complete', 'draft'].includes(p.status)) return;
  if (done(getTask(p, 'check'))) {
    p.status = 'review';
    return;
  }
  const active = p.tasks.some(
    (t) =>
      ['running', 'waiting'].includes(t.status) ||
      (t.status === 'queued' && t.deps.every((k) => done(getTask(p, k)))),
  );
  p.status = active
    ? 'running'
    : p.tasks.some((t) => ['failed', 'blocked'].includes(t.status))
      ? 'attention'
      : 'running';
}
function addArtifact(p, t, kind, url, label, extra = {}) {
  const id = t.key + '-' + kind + '-' + p.artifacts.length;
  p.artifacts.push({ id, kind, url, label, assetKey: t.assetKey, ...extra });
}
// Reconcile the graph after parsing and after each individual decision. A pending
// decision owns one slot; it cannot hold back grayboxing or unrelated assets.
function expand(p) {
  function ensure(op, deps, asset) {
    const key = asset ? op + ':' + asset.id : op;
    let current = getTask(p, key);
    if (!current) {
      current = task(op, deps, asset);
      p.tasks.push(current);
    } else current.deps = deps;
    return current;
  }
  ensure('layout', ['parse']);
  const placements = [];
  for (const asset of p.spec.assets) {
    const previousMatch = getTask(p, 'match:' + asset.id);
    const match = ensure('match', ['parse'], asset);
    if (!previousMatch && asset.match) {
      // Older projects persisted all decisions under one global match task.
      match.status = asset.match.status === 'review' ? 'blocked' : 'done';
      if (match.status === 'blocked') match.error = '候选模型需要人工核对。';
    }
    let prerequisite = match.key;
    if (asset.match?.status === 'new') {
      for (const op of ['brief', 'concept', 'segment', 'model', 'import', 'review']) {
        const current = ensure(op, [prerequisite], asset);
        prerequisite = current.key;
      }
    }
    placements.push(ensure('place', ['layout', prerequisite], asset).key);
  }
  ensure('check', placements);
}
export class Harness {
  constructor(repository, env = process.env, options = {}) {
    this.repo = repository;
    this.env = env;
    this.search = options.search || new AssetSearch(repository, env);
    this.provider =
      options.provider ||
      (env.STUDIO_ART_URL && env.STUDIO_ART_KEY
        ? createArtProvider({ baseUrl: env.STUDIO_ART_URL, apiKey: env.STUDIO_ART_KEY })
        : null);
    this.active = new Map();
    this.editorBusy = new Set();
    this.timers = new Set();
    this.closed = false;
    this.pumping = false;
    this.nextTimer = null;
    this.pollMs = options.pollMs ?? 3000;
    this.integration = {
      model: Boolean(env.STUDIO_MODEL_URL && env.STUDIO_MODEL_KEY && env.STUDIO_MODEL),
      embedding: Boolean(this.search.remote || process.platform === 'darwin'),
      art: Boolean(this.provider),
      engine: Boolean(env.STUDIO_ENGINE_MCP_URL),
    };
  }
  seed() {
    for (const kind of ['counter', 'plant']) {
      const id = 'sample-' + kind;
      if (this.repo.cards().some((a) => a.id === id)) continue;
      const { name, tags } = LABELS.get(kind),
        a = { id, name, kind, parts: ['body'] };
      const bytes = makeModel(a, makeParts(a)),
        evidence = validateModel(bytes, a);
      if (!evidence.ok) throw Error('样例模型校验失败：' + JSON.stringify(evidence.issues));
      this.repo.putCard({
        ...a,
        tags,
        version: 1,
        source: 'fixture',
        description: name + '，可摆放的本地工程样例',
        url: this.repo.saveFile(bytes, 'model/gltf-binary'),
        evidence: evidence.evidence,
      });
    }
  }
  create(input) {
    const title = String(input.title || '').trim(),
      brief = String(input.brief || '').trim();
    if (!title || title.length > 100 || !brief || brief.length > 24000)
      throw problem(400, '请填写项目名称（1–100 字）和制作需求（1–24000 字）。');
    const mode = input.mode ?? 'local';
    if (!['local', 'connected'].includes(mode)) throw problem(400, '未知运行模式。');
    let references = [];
    if (input.reference) {
      const f = imageUpload(input.reference);
      references = [
        {
          name: String(input.reference.name || '项目参考图').slice(0, 120),
          url: this.repo.saveFile(f.bytes, f.mime),
          source: 'user',
        },
      ];
    } else if (mode === 'local') {
      const f = makeReference();
      references = [
        { name: '本地器型参考（流程样例）', url: this.repo.saveFile(f.bytes, f.mime), source: 'fixture' },
      ];
    }
    const styleVersion = String(input.styleVersion || (mode === 'local' ? 'local-fixture-v1' : ''))
      .trim()
      .slice(0, 120);
    const p = {
      id: newId(),
      title,
      brief,
      mode,
      references,
      engineManaged: mode === 'connected' && this.integration.engine,
      styleVersion,
      styleRules: styleSkill + '\n' + String(input.styleRules || '').slice(0, 3000),
      status: 'draft',
      createdAt: now(),
      updatedAt: now(),
      spec: { summary: '', assets: [] },
      tasks: [],
      events: [],
      scene: null,
      artifacts: [],
      reviewedVersion: null,
    };
    log(p, 'project', '项目已创建；玩法开发为后续模块。');
    return this.repo.create(p);
  }
  start(id) {
    const p = this.repo.change(id, (p) => {
      if (p.status !== 'draft') return;
      if (p.mode === 'connected' && (!p.references.some((r) => r.source === 'user') || !p.styleVersion))
        throw problem(422, '公司模式需要上传公司参考图并填写风格包版本。');
      if (p.mode === 'connected' && !this.integration.model)
        throw problem(409, '公司模型网关未就绪。可先运行本地样例。');
      p.tasks = [task('parse')];
      p.status = 'running';
      log(p, 'run', '制作规划 Agent 开始处理需求。');
    });
    this.kick();
    return p;
  }
  recover() {
    for (const s of this.repo.list().filter((p) => ['running', 'attention', 'review'].includes(p.status)))
      this.repo.change(s.id, (p) => {
        if (p.tasks.some((t) => t.key === 'match')) {
          p.tasks = p.tasks.filter((t) => t.key !== 'match');
          if (done(getTask(p, 'parse'))) {
            expand(p);
          }
        }
        if (done(getTask(p, 'parse'))) migrateLegacyModelReviews(p, this.repo);
        for (const t of p.tasks)
          if (t.status === 'running') {
            t.status = 'queued';
            log(p, 'resume', '已恢复中断的任务，沿用原请求标识。', t.key);
          }
        recompute(p);
      });
    this.kick();
  }
  kick(delay = 0) {
    if (this.closed) return;
    if (delay > 0 && this.nextTimer) return;
    if (delay === 0 && this.nextTimer) {
      clearTimeout(this.nextTimer);
      this.nextTimer = null;
    }
    if (this.nextTimer) return;
    this.nextTimer = setTimeout(() => {
      this.nextTimer = null;
      this.pump();
    }, delay);
    this.nextTimer.unref?.();
  }
  pump() {
    if (this.closed || this.pumping) return;
    this.pumping = true;
    let next = Infinity;
    try {
      for (const s of this.repo.list().filter((p) => p.status === 'running')) {
        const p = this.repo.get(s.id);
        for (const t of p.tasks) {
          if (this.active.size >= 4) break;
          const k = s.id + '/' + t.key;
          if (
            this.active.has(k) ||
            !['waiting', 'queued'].includes(t.status) ||
            !t.deps.every((d) => done(getTask(p, d)))
          )
            continue;
          // Only one asset may write to a project's editor at a time. Model jobs remain independent.
          if (
            t.op === 'place' &&
            this.usesEditor(p) &&
            [...this.active.keys()].some((key) => key.startsWith(s.id + '/place:'))
          )
            continue;
          if ((t.nextAt || 0) > Date.now()) {
            next = Math.min(next, t.nextAt - Date.now());
            continue;
          }
          const claimed = this.repo.change(s.id, (st) => {
            const item = getTask(st, t.key);
            item.status = 'running';
            item.attempt++;
            item.startedAt ??= now();
            item.beganPollingAt ??= Date.now();
          });
          const run = this.run(claimed, t.key)
            .catch((e) => {
              console.error('任务状态写入失败', e.message);
            })
            .finally(() => {
              this.active.delete(k);
              this.kick();
            });
          this.active.set(k, run);
        }
      }
    } finally {
      this.pumping = false;
    }
    if (Number.isFinite(next)) this.kick(Math.max(1, next));
  }
  async settle() {
    this.closed = true;
    clearTimeout(this.nextTimer);
    await Promise.allSettled([...this.active.values()]);
  }
  finish(p, t, apply) {
    apply?.(p, t);
    t.status = 'done';
    t.error = null;
    t.finishedAt = now();
    log(p, 'done', t.label + '完成。', t.key);
  }
  context(p, t) {
    const base = {
      role: t.role,
      task: t.label,
      project: p.id,
      specRevision: p.spec.revision || 0,
      tool: t.op,
      dependencies: t.deps,
      mode: p.mode,
    };
    if (t.op === 'parse') return { ...base, brief: p.brief };
    if (t.op === 'match') return { ...base, asset: assetRow(p, t), styleVersion: p.styleVersion };
    if (t.role === 'art')
      return {
        ...base,
        asset: assetRow(p, t),
        styleVersion: p.styleVersion,
        references: p.references,
        styleRules: p.styleRules,
        previousIssue: t.previousIssue || null,
      };
    if (t.role === 'scene')
      return {
        ...base,
        sceneVersion: p.scene?.version || 0,
        objects:
          p.scene?.objects.map((o) => ({ id: o.id, assetKey: o.assetKey, modelUrl: o.modelUrl })) || [],
        assetKey: t.assetKey,
        sceneNotes: p.spec.sceneNotes,
        sceneItems: sceneItemsFor(p.spec),
      };
    return { ...base, assets: p.spec.assets.map((a) => ({ id: a.id, name: a.name, parts: a.parts })) };
  }
  async run(snapshot, key) {
    const t = getTask(snapshot, key),
      id = snapshot.id;
    try {
      if (roles[t.op] !== t.role) throw problem(403, '当前角色无权执行该工具。');
      if (
        t.role === 'art' &&
        ['brief', 'concept'].includes(t.op) &&
        (!snapshot.styleVersion || !snapshot.references.length)
      )
        throw problem(409, '缺少风格版本或项目参考图。');
      const context = this.context(snapshot, t);
      this.repo.change(id, (p) => {
        const current = getTask(p, key);
        current.context = context;
        if (!t.remote?.id) log(p, 'tool', 'Harness 已校验角色、依赖和输入。', key);
      });
      const update = await this.action(snapshot, t);
      this.repo.change(id, (p) => {
        const current = getTask(p, key);
        update(p, current);
        recompute(p);
      });
    } catch (error) {
      this.repo.change(id, (p) => {
        const current = getTask(p, key);
        current.error = String(error.message || error).slice(0, 650);
        current.status = [403, 409, 422, 503].includes(error.status) ? 'blocked' : 'failed';
        log(p, 'error', current.error, key);
        recompute(p);
      });
    }
  }
  async action(p, t) {
    const a = assetRow(p, t),
      env = this.env,
      repo = this.repo;
    const ok = (apply) => (s, j) => this.finish(s, j, apply);
    switch (t.op) {
      case 'parse': {
        const spec = await parseSpec(p.brief, p.mode, env);
        return ok((s) => {
          s.spec = spec;
          expand(s);
        });
      }
      case 'match': {
        const match = await matchAsset(a, p, this.search, env);
        return (s, job) => {
          assetRow(s, job).match = match;
          if (match.status === 'review') {
            job.status = 'blocked';
            job.error = match.reason || '该模型的复用需要人工确认。';
            log(s, 'attention', job.error, job.key);
          } else {
            this.finish(s, job);
            expand(s);
          }
        };
      }
      case 'layout': {
        let spec = p.spec;
        if (p.mode === 'connected' && !this.usesEditor(p)) {
          const layout = await askModel(
            env,
            'scene',
            '根据场景要求为每一款资产分配初始地面坐标。输出 placements 对象数组，每项 id,x,z。坐标范围 -12 至 12，保留通道。',
            {
              notes: spec.sceneNotes,
              sceneItems: sceneItemsFor(spec),
              assets: spec.assets.map(({ id, name, instances }) => ({ id, name, instances })),
              previousIssue: t.previousIssue || null,
            },
          );
          const valid =
            Array.isArray(layout.placements) &&
            layout.placements.length === spec.assets.length &&
            spec.assets.every((a) =>
              layout.placements.some(
                (q) =>
                  q?.id === a.id &&
                  Number.isFinite(q.x) &&
                  Number.isFinite(q.z) &&
                  Math.abs(q.x) <= 12 &&
                  Math.abs(q.z) <= 12,
              ),
            );
          if (!valid) {
            const reason = '每款资产应有唯一的初始坐标，且 x、z 都在 -12 到 12 之间。';
            if (t.repairs >= 1) throw problem(422, '地编返修后坐标仍无效。' + reason);
            return (s, j) => {
              j.status = 'queued';
              j.repairs++;
              j.previousIssue = reason;
              log(s, 'repair', '将坐标校验反馈给地编重新规划。', j.key);
            };
          }
          spec = {
            ...spec,
            assets: spec.assets.map((a) => ({
              ...a,
              x: layout.placements.find((q) => q.id === a.id).x,
              z: layout.placements.find((q) => q.id === a.id).z,
            })),
          };
        }
        let scene = planScene(spec);
        const issues = layoutConflicts(scene, spec);
        if (issues.length && !this.usesEditor(p)) {
          const reason = issues.join('；');
          if (p.mode === 'connected' && t.repairs < 2)
            return (s, j) => {
              j.status = 'queued';
              j.repairs++;
              j.previousIssue = reason;
              log(s, 'repair', '地编重新规划重叠物件：' + reason, j.key);
            };
          throw problem(422, reason);
        }
        const live = this.usesEditor(p)
          ? await this.editorRun(p, { ...p, scene }, 'build', {
              requestId: 'layout-' + p.id + '-' + (p.spec.revision || 1),
            })
          : null;
        if (live) scene = live.scene;
        return ok((s) => {
          if (s.scene) throw problem(409, '布局期间场景版本已变化。');
          s.scene = scene;
          if (live) {
            s.engineManaged = true;
            s.engineReceipt = live.receipt;
          }
          log(s, 'scene', '占位场景已就绪，可在制作期间单独调整摆放。', t.key);
        });
      }
      case 'brief': {
        const brief = await artBrief(
          a,
          p,
          env,
          p.references.map((r) => repo.file(r.url)),
        );
        const url = repo.saveFile(Buffer.from(JSON.stringify(brief, null, 2)), 'application/json');
        return ok((s, j) => addArtifact(s, j, 'brief', url, a.name + ' · 美术描述'));
      }
      case 'concept':
      case 'segment':
      case 'model':
        return this.media(p, t);
      case 'import': {
        const file = lastFile(p, 'model', a.id);
        if (!file) throw problem(422, '缺少已生成的模型文件。');
        const result = validateModel(repo.file(file.url).bytes, a);
        if (!result.ok) return this.repair(p, t, result.issues);
        return ok((s, j) => {
          const row = assetRow(s, j);
          const catalogId = s.id + '-' + row.id;
          const lastPublished = repo.cards().find((c) => c.id === catalogId)?.version || 0;
          const version = Math.max(lastPublished, row.modelCandidate?.version || 0) + 1;
          const validationUrl = repo.saveFile(
            Buffer.from(JSON.stringify(result, null, 2)),
            'application/json',
          );
          addArtifact(s, j, 'validation', validationUrl, a.name + ' · GLB 校验记录', { version });
          row.modelCandidate = {
            version,
            url: file.url,
            conceptUrl: lastFile(s, 'concept', row.id)?.url,
            validationUrl,
            styleVersion: s.styleVersion,
            createdAt: now(),
            status: 'pending',
          };
          const gate = getTask(s, 'review:' + row.id);
          gate.status = 'blocked';
          gate.error = '模型结构已通过，请美术查看候选 v' + version + ' 的外观。';
          log(s, 'model-review', row.name + ' · ' + gate.error, gate.key);
        });
      }
      case 'review':
        return (s, j) => {
          j.status = 'blocked';
          j.error = '请美术检查当前候选模型，选择采用、返修或手改采用。';
        };
      case 'place': {
        const resolved = a.output || a.match;
        if (!resolved.url) throw problem(422, '没有可用的模型版本。');
        const appearance = { modelUrl: resolved.url, assetVersion: resolved.id + '@' + resolved.version };
        let live;
        if (this.usesEditor(p)) {
          const scene = replaceAppearance(p.scene, a.id, appearance, p.scene.version);
          // The engine assigns the next local revision when it returns the observed scene.
          live = await this.editorRun(p, { ...p, scene: { ...scene, version: p.scene.version } }, 'build', {
            requestId: 'place-' + a.id + '-' + appearance.assetVersion + '-' + p.scene.version,
          });
        }
        return ok((s, j) => {
          if (live) {
            if (s.scene.version !== p.scene.version) throw problem(409, '模型绑定期间场景已更新，请重试。');
            this.applyEngineResult(s, live);
          } else s.scene = replaceAppearance(s.scene, j.assetKey, appearance, s.scene.version);
          log(s, 'scene', '仅替换 ' + a.name + ' 的外观，保留实例位置、朝向和锚点。', j.key);
        });
      }
      case 'check': {
        auditScene(p, repo);
        const live = this.usesEditor(p) ? await this.editorRun(p, p, 'adopt', {}) : null;
        return ok((s, j) => {
          if (s.scene?.version !== p.scene.version) throw problem(409, '场景已更新，请重新执行核对。');
          if (live) this.applyEngineResult(s, live);
          this.recordSceneCheck(s, j);
        });
      }
      default:
        throw problem(403, '未注册的工具。');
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
  async media(p, t) {
    const a = assetRow(p, t),
      repo = this.repo,
      key = a.id;
    if (t.op === 'segment' && a.parts.length === 1)
      return (s, j) => {
        j.status = 'skipped';
        log(s, 'skip', '整体道具跳过拆分。', j.key);
      };
    const outputs = (s, j, files) => {
      for (const f of files) {
        if (!f?.bytes?.length) throw problem(502, '生成服务没有返回可存储的文件。');
        const url = repo.saveFile(f.bytes, f.mime);
        addArtifact(s, j, t.op, url, a.name + ' · ' + labels[t.op] + (f.part ? ' · ' + f.part : ''), {
          part: f.part,
          reviewRound: j.reviewRound || 1,
          ...(t.op === 'model' ? { generation: j.repairs + 1 } : {}),
        });
      }
      this.finish(s, j);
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
      result = await this.provider.poll(t.remote.id);
    } else {
      const item = lastFile(p, 'concept', key);
      const source = (url, role, part) => ({ ...repo.file(url), role, part });
      const parts = artifactsFor(p, 'segment', key);
      const newestParts = [...new Map(parts.map((f) => [f.part, f])).values()];
      const inputs =
        t.op === 'concept'
          ? p.references.map((r) => source(r.url, 'reference'))
          : t.op === 'segment'
            ? [source(item.url, 'concept')]
            : newestParts.length
              ? newestParts.map((f) => source(f.url, 'part', f.part))
              : [source(item.url, 'concept')];
      const brief = JSON.parse(repo.file(lastFile(p, 'brief', key).url).bytes);
      const round = t.reviewRound ? '/review-' + t.reviewRound : '';
      const requestKey = t.requestKey || sha(p.id + '/' + t.key + '/' + t.repairs + round);
      repo.change(p.id, (s) => {
        getTask(s, t.key).requestKey = requestKey;
      });
      const history = (a.modelReviewHistory || []).filter((r) => r.decision === 'revise');
      const instructions = history
        .slice(-4)
        .map((r) => '修改候选 v' + r.version + '：' + r.feedback)
        .join('\n');
      if (t.op === 'concept' && t.artistFeedback && a.modelCandidate?.conceptUrl)
        inputs.push(source(a.modelCandidate.conceptUrl, 'concept'));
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
        instructions: instructions || undefined,
        idempotencyKey: requestKey,
      });
    }
    // Persist provider identity before inspecting outputs; manual retry will query the same job.
    if (result.id)
      repo.change(p.id, (s) => {
        getTask(s, t.key).remote = { id: result.id };
      });
    if (result.status === 'failed') {
      repo.change(p.id, (s) => {
        getTask(s, t.key).terminalFailure = true;
      });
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
    if (t.op === 'segment' && a.parts.some((n) => !result.files.some((f) => f.part === n)))
      throw problem(422, '拆分结果没有覆盖要求的全部部件。');
    return (s, j) => outputs(s, j, result.files);
  }
  resolve(id, body) {
    const p = this.repo.change(id, (p) => {
      const t = getTask(p, 'match:' + body.assetKey),
        a = p.spec.assets.find((a) => a.id === body.assetKey);
      if (t?.status !== 'blocked' || a?.match?.status !== 'review')
        throw problem(409, '该对象没有待确认匹配。');
      if (body.newModel) a.match = { status: 'new', manual: true };
      else {
        const c = repoCard(this.repo, body.assetId, body.version);
        if (
          !a.match.candidates.some((x) => x.id === c.id && x.version === c.version) ||
          !checkCandidate(a, c, p).compatible
        )
          throw problem(422, '候选与该模型的硬性要求不符。');
        a.match = { status: 'reuse', id: c.id, version: c.version, url: c.url, name: c.name, manual: true };
      }
      log(p, 'decision', a.name + ' 的匹配结果已人工确认。', t.key);
      this.finish(p, t);
      expand(p);
      recompute(p);
    });
    this.kick();
    return p;
  }
  retry(id, key) {
    const p = this.repo.change(id, (p) => {
      if (key === 'match') {
        // Compatibility with clients which retry the former project-wide task.
        const retryable = p.tasks.filter(
          (item) =>
            item.op === 'match' &&
            ['failed', 'blocked'].includes(item.status) &&
            assetRow(p, item)?.match?.status !== 'review',
        );
        if (!retryable.length) throw problem(409, '没有可重试的检索；候选待确认时请先作出选择。');
        for (const item of retryable) {
          item.status = 'queued';
          item.error = null;
          item.nextAt = 0;
        }
        log(p, 'retry', '已重试中断的单项检索。', key);
        recompute(p);
        return;
      }
      const t = getTask(p, key);
      if (!t || !['failed', 'blocked'].includes(t.status))
        throw problem(409, '只有失败或阻塞的任务可以重试。');
      if (t.op === 'review') throw problem(409, '请在模型验收接口提交采用、返修或人工补交决定。');
      if (t.op === 'match' && assetRow(p, t)?.match?.status === 'review')
        throw problem(409, '请先处理待确认的资产匹配。');
      if (t.terminalFailure) {
        if (t.repairs >= PROVIDER_LIMIT - 1)
          throw problem(422, '该任务已达到生成次数上限，请人工处理供应商问题。');
        t.remote = null;
        t.requestKey = null;
        t.repairs++;
        t.terminalFailure = false;
      }
      t.status = 'queued';
      t.error = null;
      t.nextAt = 0;
      t.beganPollingAt = null;
      log(p, 'retry', '人工发起重试，已知的供应商任务将继续查询。', key);
      recompute(p);
    });
    this.kick();
    return p;
  }
  reviewModel(id, input) {
    const p = this.repo.change(id, (p) => {
      const row = p.spec.assets.find((a) => a.id === input.assetKey);
      const candidate = row?.modelCandidate;
      const review = getTask(p, 'review:' + input.assetKey);
      if (!candidate || !review || candidate.version !== input.version)
        throw problem(409, '候选模型已变化，请打开当前版本再处理。');
      if (!['approve', 'revise', 'adopt'].includes(input.decision))
        throw problem(422, '请选择采用、反馈返修或手改采用。');
      if (candidate.status !== 'pending' || review.status !== 'blocked')
        throw problem(409, '该候选模型已处理。');

      if (input.decision === 'revise') {
        const stage = revisionStart(input, row);
        const feedback = input.feedback.trim();
        recordDecision(row, candidate, 'revise', { feedback, fromStage: stage });
        queueModelRevision(p, row, candidate, feedback, stage);
        log(p, 'feedback', row.name + ' v' + candidate.version + ' 由美术退回：' + feedback, review.key);
      } else {
        let selected, manualValidationUrl;
        if (input.decision === 'adopt') {
          const { card, validation } = this.checkedManualModel(row, input.assetId, input.assetVersion);
          selected = card;
          manualValidationUrl = this.repo.saveFile(
            Buffer.from(JSON.stringify(validation)),
            'application/json',
          );
          addArtifact(p, review, 'validation', manualValidationUrl, '手调模型核对记录');
        } else {
          const validation = JSON.parse(this.repo.file(candidate.validationUrl).bytes);
          const reviewedAt = now();
          const revisions = (row.modelReviewHistory || []).filter((r) => r.decision === 'revise');
          // Once an artist changes the brief, the original text no longer proves
          // the final model's colour or use. Keep feedback as history only.
          const features = revisions.length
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
              featureEvidence: revisions.length ? 'unverified-after-revision' : 'reviewed-brief',
            },
          };
          if (this.repo.cards().some((c) => c.id === selected.id && c.version === selected.version))
            throw problem(409, '该模型版本已发布，请重新加载。');
          this.repo.putCard(selected);
        }
        row.output = { id: selected.id, version: selected.version, url: selected.url };
        recordDecision(row, candidate, input.decision, {
          output: row.output,
          ...(manualValidationUrl ? { manualValidationUrl } : {}),
        });
        this.finish(p, review);
        log(
          p,
          'manual',
          row.name + (input.decision === 'adopt' ? ' 已采用手动调整后的模型。' : ' 外观已获美术确认。'),
          review.key,
        );
      }
      recompute(p);
    });
    this.kick();
    return p;
  }
  checkedManualModel(row, assetId, version) {
    const card = repoCard(this.repo, assetId, version);
    if (card.source !== 'upload') throw problem(422, '请选择美术人员上传的模型版本。');
    const validation = validateModel(this.repo.file(card.url).bytes, row);
    if (!validation.ok) throw problem(422, '人工模型仍有待修复项：' + validation.issues.join('；'));
    return { card, validation };
  }
  replaceFailedAsset(id, input) {
    const p = this.repo.change(id, (p) => {
      const row = p.spec.assets.find((a) => a.id === input.assetKey);
      const tasks = p.tasks.filter((t) => t.role === 'art' && t.assetKey === input.assetKey);
      if (
        !row ||
        !tasks.some((t) => t.op !== 'review' && ['blocked', 'failed'].includes(t.status)) ||
        tasks.some((t) => ['running', 'waiting'].includes(t.status))
      )
        throw problem(409, '仅可接手已经停止的模型制作任务。');
      const { card, validation } = this.checkedManualModel(row, input.assetId, input.version);
      for (const t of tasks)
        if (!done(t)) {
          t.status = 'skipped';
          t.finishedAt = now();
          t.error = null;
        }
      row.output = { id: card.id, version: card.version, url: card.url };
      const checked = getTask(p, 'import:' + row.id);
      const prior = row.modelCandidate;
      const candidate = {
        version: (prior?.version || 0) + 1,
        url: card.url,
        styleVersion: p.styleVersion,
        createdAt: now(),
      };
      candidate.validationUrl = this.repo.saveFile(
        Buffer.from(JSON.stringify(validation)),
        'application/json',
      );
      addArtifact(p, checked, 'validation', candidate.validationUrl, '人工补交模型核对记录');
      recordDecision(row, candidate, 'adopt', { output: row.output });
      log(p, 'manual', row.name + ' 已使用人工上传的模型，恢复下游场景任务。', checked.key);
      recompute(p);
    });
    this.kick();
    return p;
  }
  usesEditor(p) {
    return p.engineManaged ?? Boolean(p.mode === 'connected' && this.integration.engine && !p.scene);
  }
  recordSceneCheck(p, t) {
    const report = auditScene(p, this.repo);
    const conflicts = layoutConflicts(p.scene, p.spec);
    if (conflicts.length) throw problem(422, conflicts.join('；'));
    addArtifact(
      p,
      t,
      'scene-check',
      this.repo.saveFile(Buffer.from(JSON.stringify(report, null, 2)), 'application/json'),
      '场景资产逐项核对记录',
    );
  }
  async withEditor(id, work) {
    if (this.editorBusy.has(id)) throw problem(409, '该场景正在执行引擎操作，请稍后重试。');
    this.editorBusy.add(id);
    try {
      return await work();
    } finally {
      this.editorBusy.delete(id);
    }
  }
  async editorRun(snapshot, project, mode, options) {
    const expected = snapshot.scene?.version ?? null;
    return this.withEditor(project.id, () =>
      runSceneAgent({
        environment: this.env,
        project,
        repo: this.repo,
        mode,
        ...options,
        assertCurrent: () => {
          if ((this.repo.get(project.id).scene?.version ?? null) !== expected)
            throw problem(409, '工作台场景已更新，请从最新版本重新执行。');
        },
      }),
    );
  }
  applyEngineResult(p, live) {
    p.engineManaged = true;
    p.scene = live.scene;
    p.engineReceipt = live.receipt;
    p.witness = live.witness;
    p.reviewedVersion = null;
    if (p.status === 'complete') p.status = 'review';
  }
  async editEngine(id, body) {
    const p = this.repo.get(id),
      mode = body.mode;
    if (!p.scene || p.scene.version !== body.version) throw problem(409, '请使用当前场景版本。');
    if (!['feedback', 'adopt', 'build'].includes(mode)) throw problem(400, '未知场景操作。');
    if (!['review', 'complete'].includes(p.status))
      throw problem(409, '请在模型到位并完成场景核对后提交镜头修改。');
    const { feedback, editableIds, lockedIds, allowCamera, allowLight } = body;
    if (mode === 'feedback' && (typeof feedback !== 'string' || !feedback.trim() || feedback.length > 3000))
      throw problem(400, '请提供具体的美术反馈。');
    const requestId = sha(
      JSON.stringify([id, p.scene.version, mode, feedback, editableIds, lockedIds, allowCamera, allowLight]),
    );
    const live = await this.editorRun(p, p, mode, {
      feedback,
      editableIds,
      lockedIds,
      allowCamera,
      allowLight,
      requestId,
    });
    return this.repo.change(id, (current) => {
      if (current.scene?.version !== body.version) throw problem(409, '引擎操作期间工作台场景已更新。');
      this.applyEngineResult(current, live);
      this.recordSceneCheck(current, getTask(current, 'check'));
      log(
        current,
        'engine',
        mode === 'feedback'
          ? '地编已按反馈完成调整，等待美术查看新镜头。'
          : '已从引擎保存当前场景与目标镜头。',
        undefined,
        { mode, feedback, requestId },
      );
      if (mode === 'adopt')
        sealApproval(
          current,
          this.repo,
          { version: current.scene.version, witnessUrl: live.witness.url },
          { engineRequired: true },
        );
    });
  }
  manualScene(id, body) {
    if (this.editorBusy.has(id)) throw problem(409, '该场景正在执行引擎操作。');
    return this.repo.change(id, (p) => {
      if (!p.scene) throw problem(409, '场景尚未生成。');
      if (this.usesEditor(p))
        throw problem(409, '此项目由引擎保存场景，请在引擎中手调后调用 scene-agent 的 adopt。');
      const updated = patchScene(p.scene, body.version, body.changes);
      if (updated !== p.scene) {
        p.scene = updated;
        p.reviewedVersion = null;
        p.witness = null;
        const t = getTask(p, 'check');
        if (['complete', 'review'].includes(p.status)) {
          this.recordSceneCheck(p, t);
          p.status = 'review';
        } else if (t && ['blocked', 'failed'].includes(t.status)) {
          t.status = 'queued';
          t.error = null;
          recompute(p);
          this.kick();
        }
        log(p, 'manual', '人工摆放已保存至场景 v' + p.scene.version + '。');
      }
      if (body.adopt) {
        stageWitness(p, this.repo, { ...body, version: p.scene.version });
        sealApproval(p, this.repo, { version: p.scene.version, witnessUrl: p.witness.url });
      }
    });
  }
  async approve(id, input) {
    if (typeof input === 'number') input = { version: input };
    const snapshot = this.repo.get(id);
    const seal = () =>
      this.repo.change(id, (p) => {
        if (input.image) {
          if (this.usesEditor(p)) throw problem(409, '已连接引擎的项目须使用目标镜头的原始截图。');
          stageWitness(p, this.repo, input);
        }
        sealApproval(p, this.repo, input, { engineRequired: this.usesEditor(p) });
      });
    if (!this.usesEditor(snapshot) || snapshot.status === 'complete') return seal();
    if (snapshot.scene?.version !== input.version || snapshot.witness?.source !== 'engine')
      throw problem(409, '请先获取当前引擎场景的目标镜头。');
    return this.withEditor(id, async () => {
      await verifyEngineRevision({
        environment: this.env,
        project: snapshot,
        engineVersion: snapshot.witness.engineVersion,
      });
      return seal();
    });
  }
}
function repoCard(r, id, version) {
  const c = r.cards().find((c) => c.id === id && c.version === version);
  if (!c) throw problem(404, '找不到资产版本。');
  return c;
}
