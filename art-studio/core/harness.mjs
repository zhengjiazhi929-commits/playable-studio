import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { problem, now, newId, log, imageUpload } from './db.mjs';
import { parseSpec, artBrief, LABELS } from './spec.mjs';
import { askModel } from './gateway.mjs';
import { AssetSearch } from './search.mjs';
import {
  makeReference,
  makeConcept,
  makeParts,
  makePartImage,
  makeModel,
  validateModel,
} from '../art/tools.mjs';
import { createArtProvider } from '../art/provider.mjs';
import { planScene, patchScene, replaceAppearance } from '../scene/tools.mjs';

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
function expand(p) {
  if (getTask(p, 'layout')) return;
  p.tasks.push(task('layout', ['match']));
  const ready = [];
  for (const a of p.spec.assets) {
    if (a.match.status === 'new') {
      let prev = 'match';
      for (const op of ['brief', 'concept', 'segment', 'model', 'import']) {
        const t = task(op, [prev], a);
        p.tasks.push(t);
        prev = t.key;
      }
      const place = task('place', ['layout', prev], a);
      p.tasks.push(place);
      ready.push(place.key);
    } else {
      const place = task('place', ['layout'], a);
      p.tasks.push(place);
      ready.push(place.key);
    }
  }
  p.tasks.push(task('check', ready));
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
      p.tasks = [task('parse'), task('match', ['parse'])];
      p.status = 'running';
      log(p, 'run', '主 Agent 开始处理需求。');
    });
    this.kick();
    return p;
  }
  recover() {
    for (const s of this.repo.list().filter((p) => ['running', 'attention'].includes(p.status)))
      this.repo.change(s.id, (p) => {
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
        });
      }
      case 'match': {
        const items = [];
        for (const request of p.spec.assets) {
          if (request.match?.manual) {
            items.push(request);
            continue;
          }
          const result = await this.search.find(request.name, {
            connected: p.mode === 'connected',
            limit: 4,
          });
          const compatible = (c) => request.parts.every((v) => c.parts.includes(v));
          const approvedStyle = (c) =>
            p.mode !== 'connected' || (c.styleVersion && c.styleVersion === p.styleVersion);
          const exact = result.assets.find((c) => c.exact && compatible(c) && approvedStyle(c));
          const candidates = result.assets
            .filter((c) => c.exact || c.score >= 0.58)
            .map((c) => ({
              id: c.id,
              version: c.version,
              name: c.name,
              score: c.score,
              parts: c.parts,
              compatible: compatible(c),
            }));
          let match = exact
            ? { status: 'reuse', id: exact.id, version: exact.version, url: exact.url, name: exact.name }
            : candidates.length
              ? { status: 'review', candidates }
              : { status: 'new' };
          if (p.mode === 'connected' && !exact && candidates.some((c) => c.compatible)) {
            const verdict = await askModel(
              env,
              'main',
              '核对检索到的模型，比较用途、可动部件与项目风格。输出 decision（reuse、review 或 new）、候选 id 和一句 reason。证据不足请用 review。',
              {
                request,
                candidates: result.assets
                  .filter((c) => candidates.some((k) => k.id === c.id))
                  .map(({ id, name, description, parts, tags, score, styleVersion }) => ({
                    id,
                    name,
                    description,
                    parts,
                    tags,
                    score,
                    styleVersion,
                  })),
                styleVersion: p.styleVersion,
              },
            );
            match.reason = String(verdict.reason || '').slice(0, 300);
            const selected = result.assets.find(
              (c) => c.id === verdict.id && candidates.some((k) => k.id === c.id && k.compatible),
            );
            if (verdict.decision === 'reuse' && selected && approvedStyle(selected) && selected.score >= 0.82)
              match = {
                status: 'reuse',
                id: selected.id,
                version: selected.version,
                url: selected.url,
                name: selected.name,
                reason: match.reason,
              };
          }
          items.push({ ...request, match: { ...match, method: result.method } });
        }
        return (s, j) => {
          s.spec.assets = items;
          if (items.some((a) => a.match.status === 'review')) {
            j.status = 'blocked';
            j.error = '相近候选需要核对，请确认复用或新做。';
            log(s, 'attention', j.error, j.key);
          } else {
            this.finish(s, j);
            expand(s);
          }
        };
      }
      case 'layout': {
        let spec = p.spec;
        if (p.mode === 'connected') {
          const layout = await askModel(
            env,
            'scene',
            '根据场景要求为每一款资产分配初始地面坐标。输出 placements 对象数组，每项 id,x,z。坐标范围 -12 至 12，保留通道。',
            {
              notes: spec.sceneNotes,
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
        const scene = planScene(spec);
        return ok((s) => {
          s.scene = scene;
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
        const id = p.id + '-' + a.id,
          card = {
            id,
            version: 1,
            name: a.name,
            kind: a.kind,
            description: a.description,
            styleVersion: p.styleVersion,
            parts: a.parts,
            tags: LABELS.get(a.kind)?.tags || [a.name],
            url: file.url,
            source: p.mode === 'local' ? 'fixture' : 'generated',
            previewUrl: lastFile(p, 'concept', a.id)?.url,
            evidence: result.evidence,
          };
        return ok((s, j) => {
          repo.putCard(card);
          const row = assetRow(s, j);
          row.output = { id, version: 1, url: file.url };
          addArtifact(
            s,
            j,
            'validation',
            repo.saveFile(Buffer.from(JSON.stringify(result, null, 2)), 'application/json'),
            a.name + ' · GLB 校验记录',
          );
        });
      }
      case 'place': {
        // Take the current revision when applying the write; only appearance fields are writable.
        const resolved = a.output || a.match;
        if (!resolved.url) throw problem(422, '没有可用的模型版本。');
        return ok((s, j) => {
          s.scene = replaceAppearance(
            s.scene,
            j.assetKey,
            { modelUrl: resolved.url, assetVersion: resolved.id + '@' + resolved.version },
            s.scene.version,
          );
          log(s, 'scene', '仅替换 ' + a.name + ' 的外观，保留实例位置、朝向和锚点。', j.key);
        });
      }
      case 'check': {
        const expected = p.spec.assets.reduce((n, a) => n + a.instances, 0);
        if (
          p.scene.objects.length !== expected ||
          p.scene.objects.some((o) => !o.modelUrl || !o.assetVersion)
        )
          throw problem(422, '场景实例缺少可用的正式模型。');
        const report = {
          sceneVersion: p.scene.version,
          objects: p.scene.objects.map(({ id, assetKey, assetVersion, x, z }) => ({
            id,
            assetKey,
            assetVersion,
            x,
            z,
          })),
          checks: ['实例数量', '资产版本', '可读取模型'],
          pending: ['人工目标镜头验收'],
        };
        for (const o of p.scene.objects) repo.file(o.modelUrl);
        return ok((s, j) => {
          addArtifact(
            s,
            j,
            'scene-check',
            repo.saveFile(Buffer.from(JSON.stringify(report, null, 2)), 'application/json'),
            '场景资产核对记录',
          );
        });
      }
      default:
        throw problem(403, '未注册的工具。');
    }
  }
  async repair(p, t, issues) {
    const reason = issues.join('；').slice(0, 500);
    const outputs = artifactsFor(p, 'model', t.assetKey);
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
      const requestKey = t.requestKey || sha(p.id + '/' + t.key + '/' + t.repairs);
      repo.change(p.id, (s) => {
        getTask(s, t.key).requestKey = requestKey;
      });
      result = await this.provider.submit({
        stage: t.op,
        asset: {
          ...a,
          description: brief.description,
          styleVersion: p.styleVersion,
          repair: t.previousIssue || null,
        },
        inputs,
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
      const t = getTask(p, 'match'),
        a = p.spec.assets.find((a) => a.id === body.assetKey);
      if (t?.status !== 'blocked' || a?.match?.status !== 'review')
        throw problem(409, '该对象没有待确认匹配。');
      if (body.newModel) a.match = { status: 'new', manual: true };
      else {
        const c = repoCard(this.repo, body.assetId, body.version);
        if (
          !a.match.candidates.some((x) => x.id === c.id && x.version === c.version) ||
          !a.parts.every((k) => c.parts.includes(k))
        )
          throw problem(422, '候选缺少所需分件，不能直接复用。');
        a.match = { status: 'reuse', id: c.id, version: c.version, url: c.url, name: c.name, manual: true };
      }
      log(p, 'decision', a.name + ' 的匹配结果已人工确认。', 'match');
      if (p.spec.assets.every((x) => x.match.status !== 'review')) {
        this.finish(p, t);
        expand(p);
        recompute(p);
      }
    });
    this.kick();
    return p;
  }
  retry(id, key) {
    const p = this.repo.change(id, (p) => {
      const t = getTask(p, key);
      if (!t || !['failed', 'blocked'].includes(t.status))
        throw problem(409, '只有失败或阻塞的任务可以重试。');
      if (t.op === 'match' && p.spec.assets.some((a) => a.match?.status === 'review'))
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
  replaceFailedAsset(id, input) {
    const p = this.repo.change(id, (p) => {
      const row = p.spec.assets.find((a) => a.id === input.assetKey);
      const tasks = p.tasks.filter((t) => t.role === 'art' && t.assetKey === input.assetKey);
      if (
        !row ||
        !tasks.some((t) => ['blocked', 'failed'].includes(t.status)) ||
        tasks.some((t) => ['running', 'waiting'].includes(t.status))
      )
        throw problem(409, '仅可接手已经停止的模型制作任务。');
      const card = repoCard(this.repo, input.assetId, input.version);
      if (card.source !== 'upload') throw problem(422, '请选择美术人员上传的模型版本。');
      const validation = validateModel(this.repo.file(card.url).bytes, row);
      if (!validation.ok) throw problem(422, '人工模型仍有待修复项：' + validation.issues.join('；'));
      for (const t of tasks)
        if (!done(t)) {
          t.status = 'skipped';
          t.finishedAt = now();
          t.error = null;
        }
      row.output = { id: card.id, version: card.version, url: card.url };
      const checked = getTask(p, 'import:' + row.id);
      addArtifact(
        p,
        checked,
        'validation',
        this.repo.saveFile(Buffer.from(JSON.stringify(validation, null, 2)), 'application/json'),
        '人工补交模型核对记录',
      );
      log(p, 'manual', row.name + ' 已使用人工上传的模型，恢复下游场景任务。', checked.key);
      recompute(p);
    });
    this.kick();
    return p;
  }
  manualScene(id, body) {
    return this.repo.change(id, (p) => {
      if (!p.scene) throw problem(409, '场景尚未生成。');
      const updated = patchScene(p.scene, body.version, body.changes);
      if (updated === p.scene) return;
      p.scene = updated;
      p.reviewedVersion = null;
      p.witness = null;
      if (['complete', 'review'].includes(p.status)) {
        const report = {
          sceneVersion: updated.version,
          objects: updated.objects,
          checks: ['实例引用完整', '人工摆放已更新'],
          pending: ['人工目标镜头验收'],
        };
        for (const object of updated.objects) this.repo.file(object.modelUrl);
        addArtifact(
          p,
          getTask(p, 'check'),
          'scene-check',
          this.repo.saveFile(Buffer.from(JSON.stringify(report, null, 2)), 'application/json'),
          '人工调整后的场景核对记录',
        );
      }
      if (p.status === 'complete') p.status = 'review';
      log(p, 'manual', '人工摆放已保存至场景 v' + p.scene.version + '。');
    });
  }
  approve(id, version) {
    return this.repo.change(id, (p) => {
      if (!['review', 'complete'].includes(p.status) || !p.scene || p.scene.version !== version)
        throw problem(409, '请对当前已核对的场景版本验收。');
      if (p.status === 'complete') return;
      if (p.witness?.version !== version) throw problem(422, '请先保存该版本的预览截图。');
      p.status = 'complete';
      p.reviewedVersion = version;
      log(p, 'review', '美术已确认场景 v' + version + '，可以导出。');
    });
  }
}
function repoCard(r, id, version) {
  const c = r.cards().find((c) => c.id === id && c.version === version);
  if (!c) throw problem(404, '找不到资产版本。');
  return c;
}
