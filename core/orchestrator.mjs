import { readFileSync } from 'node:fs';
import { imageUpload } from '../storage/files.mjs';
import { AssetSearch } from '../assets/search.mjs';
import { seedCatalog } from '../assets/catalog.mjs';
import { makeReference } from '../capabilities/tools/model-production/tools.mjs';
import { ModelSettings } from '../capabilities/models/settings.mjs';
import { ProviderCapacity } from '../capabilities/models/provider-capacity.mjs';
import { MediaJobs } from '../capabilities/models/media-jobs.mjs';
import { ModelProductionAgent } from '../agents/model-3d/production.mjs';
import { migrateLegacyModelReviews } from '../review/model-review.mjs';
import { expand, runPlanningTask, resolveMatch } from '../workflows/production.mjs';
import { reviewModel, replaceFailedAsset, migrateWholeAssetTasks } from '../workflows/model-production.mjs';
import { takeOverModel } from '../workflows/model-takeover.mjs';
import { configuredEngineUrl, selectProjectEngine } from '../capabilities/mcp/client/project-engine.mjs';
import { recordSceneProgress } from '../agents/level-design/progress.mjs';
import { controlScene } from '../workflows/scene-control-handover.mjs';
import { finishPause, initialNotes } from '../workflows/scene-control.mjs';
import { ProjectWorkbench } from '../workflows/project-workbench.mjs';
import { ProjectConversation } from '../workflows/project-conversation.mjs';
import { SceneProduction } from '../workflows/scene-production.mjs';
import { assetRow, done, getTask, pausedForTask, canClaimTask, ownsClaim, recompute, task } from './task-state.mjs';
import { taskContext } from './context.mjs';
import { assertTaskAllowed, PROVIDER_LIMIT } from './tool-policy.mjs';
import { problem } from './errors.mjs';
import { log, newId, now } from './events.mjs';

const styleSkill = readFileSync(
  new URL('../capabilities/skills/company-art-style/SKILL.md', import.meta.url),
  'utf8',
);

export class Harness {
  constructor(repository, env = process.env, options = {}) {
    this.repo = repository;
    this.styleSkill = options.styleSkill ?? styleSkill;
    this.modelSettings = options.modelSettings || new ModelSettings(repository, env);
    this.capacity = new ProviderCapacity(() => this.kick());
    this.modelAbort = new AbortController();
    this.env = { ...env, modelSettings: this.modelSettings, capacity: this.capacity, modelSignal: this.modelAbort.signal };
    this.search = options.search || new AssetSearch(repository, env);
    this.active = new Map();
    this.draining = new Set();
    this.closed = false;
    this.pumping = false;
    this.nextTimer = null;
    this.pollMs = options.pollMs ?? 3000;
    this.mediaJobs = new MediaJobs(repository, this.modelSettings, this.capacity, options.provider, this.pollMs);
    const search = this.search, settings = this.modelSettings;
    this.integration = {
      get model() { return settings.resolve('planning').configured; },
      get embedding() { return Boolean(search.vectorAvailable ?? search.remote); },
      get art() { return ['concept', 'model'].every(stage => settings.resolve(stage).configured || Boolean(options.provider)); },
      engine: Boolean(env.STUDIO_ENGINE_MCP_URL || env.STUDIO_COCOS_MCP_URL || env.STUDIO_UNITY_MCP_URL),
    };
    this.modelAgent = new ModelProductionAgent(repository, this.env, this.mediaJobs, this.pollMs);
    this.workbench = new ProjectWorkbench(this);
    this.conversation = new ProjectConversation(this);
    this.sceneProduction = new SceneProduction(repository, this.env, () => this.kick());
  }

  seed() {
    return seedCatalog(this.repo);
  }
  create(input) {
    const title = String(input.title || '').trim(),
      brief = String(input.brief || '').trim();
    if (!title || title.length > 100 || !brief || brief.length > 24000)
      throw problem(400, '请填写项目名称（1–100 字）和制作需求（1–24000 字）。');
    const mode = input.mode ?? 'local';
    if (!['local', 'connected'].includes(mode)) throw problem(400, '未知运行模式。');
    const engine = selectProjectEngine(input.engine);
    // A default port enables explicit sync. Only configured company endpoints
    // opt the project into background writes in the editor.
    const engineManaged = mode === 'connected' && Boolean(configuredEngineUrl(this.env, engine));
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
      engine, engineManaged,
      sceneControl: { state: 'running', paused: false, revision: 0 },
      sceneFeedback: [],
      styleVersion,
      styleRules: this.styleSkill + '\n' + String(input.styleRules || '').slice(0, 3000),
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
      if (p.mode === 'connected' && !p.plannedAt && !this.integration.model)
        throw problem(409, '请在「服务连接 → 模型设置」为「需求解析与项目规划」配置模型网关。');
      if (this.workbench.planning.has(id)) throw problem(409, '规格正在整理，请等待规划完成。');
      if (p.plannedAt && !p.spec.assets.length) throw problem(422, '开始制作前，请先在资产清单中添加至少一款模型。');
      p.tasks = [task('parse'), ...p.tasks.filter(t => t.op === 'feedback' || t.viewAngle)];
      p.status = 'running';
      if (p.plannedAt) {
        Object.assign(p.tasks[0], { status: 'done', finishedAt: p.plannedAt });
        expand(p);
        recompute(p);
        recordSceneProgress(p, 'layout-queued', '已采用确认的规格，地编等待开始搭建。', { taskKey: 'layout' });
        log(p, 'run', '已按规格 v' + p.spec.revision + ' 启动制作。');
      } else {
        recordSceneProgress(p, 'waiting-spec', '地编正在等待规划产出场景要求。');
        log(p, 'run', '制作规划 Agent 开始处理需求。');
      }
    });
    this.kick();
    return p;
  }
  recover() {
    for (const summary of this.repo.list()) {
      const active = ['running', 'attention', 'review'].includes(summary.status);
      this.repo.change(summary.id, (p) => {
        for (const t of p.tasks) this.mediaJobs.restoreTask(p, t);
        migrateWholeAssetTasks(p);
        if (!active) {
          if (p.status === 'draft') {
            for (const t of p.tasks) if (t.viewAngle && t.status === 'running') t.status = 'queued';
          }
          return;
        }
        if (p.tasks.some((t) => t.key === 'match')) {
          p.tasks = p.tasks.filter((t) => t.key !== 'match');
          if (done(getTask(p, 'parse'))) {
            expand(p);
          }
        }
        if (done(getTask(p, 'parse'))) migrateLegacyModelReviews(p, this.repo);
        for (const t of p.tasks) {
          if (t.status === 'running') {
            t.status = 'queued';
            if (!pausedForTask(p, t)) log(p, 'resume', '已恢复中断的任务，沿用原请求标识。', t.key);
          }
        }
        finishPause(p);
        recompute(p);
      }, p => Array.isArray(p.tasks) && (active || p.tasks.some(t => t.op === 'segment' || (p.status === 'draft' && t.viewAngle && !done(t)))));
    }
    this.kick();
  }

  // A provider can finish after an artist takes over. Free its logical slot
  // immediately; settle() still waits for its fenced callback on shutdown.
  releaseAssetRuns(id, assetKey, shouldRelease = () => true) {
    for (const [key, run] of this.active) {
      if (run.projectId === id && run.task.role === 'art' && run.task.assetKey === assetKey && shouldRelease(run.task)) {
        this.active.delete(key);
        this.draining.add(run.promise);
        run.controller.abort();
      }
    }
  }
  kick(delay = 0) {
    if (this.closed) return;
    const wake = Date.now() + delay;
    if (this.nextTimer && this.nextWake <= wake) return;
    clearTimeout(this.nextTimer);
    this.nextWake = wake;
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
      this.mediaJobs.sweep(delay => this.kick(delay));
      const projects = this.repo.runnableProjects();
      const offset = projects.findIndex(p => p.id === this.lastScheduledProject) + 1;
      for (const s of [...projects.slice(offset), ...projects.slice(0, offset)]) {
        const p = this.repo.get(s.id);
        for (const t of p.tasks) {
          if (p.status === 'draft' && !t.viewAngle) continue;
          // Queued chat calls can be waiting for a rendering slot. Reserve a
          // separate poll lane so existing renders can always finish and free it.
          const poll = Boolean(t.requestKey || t.remote?.id) && ['concept', 'model'].includes(t.op);
          if (Array.from(this.active.values()).filter(run => run.poll === poll).length >= 4) continue;
          const k = s.id + '/' + t.key;
          if (this.active.has(k) || !canClaimTask(p, t)) continue;
          if (t.role === 'scene' && this.sceneProduction.editorBusy.has(s.id)) continue;
          if ((t.nextAt || 0) > Date.now()) {
            next = Math.min(next, t.nextAt - Date.now());
            continue;
          }
          const lease = this.mediaJobs.admit(p, t);
          if (lease === false) continue;
          const claimed = this.repo.change(s.id, (st) => {
            const item = getTask(st, t.key);
            item.status = 'running';
            item.attempt = (item.attempt ?? 0) + 1;
            item.startedAt ??= now();
            item.beganPollingAt ??= Date.now();
          }, (st) => (st.status === 'running' || (st.status === 'draft' && t.viewAngle)) && canClaimTask(st, getTask(st, t.key)));
          if (!claimed) { this.mediaJobs.releaseUnsubmitted(lease); continue; }
          const controller = new AbortController();
          const run = this.run(claimed, t.key, controller.signal, lease)
            .catch((e) => {
              console.error('任务状态写入失败', e.message);
            })
            .finally(() => {
              if (this.active.get(k)?.promise === run) this.active.delete(k);
              this.draining.delete(run);
              this.mediaJobs.releaseUnsubmitted(lease);
              this.kick();
            });
          this.active.set(k, { projectId: s.id, task: t, controller, promise: run, poll });
          this.lastScheduledProject = s.id;
        }
      }
    } finally {
      this.pumping = false;
    }
    if (Number.isFinite(next)) this.kick(Math.max(1, next));
  }
  async settle() {
    this.closed = true;
    this.modelAbort.abort();
    this.capacity.close();
    clearTimeout(this.nextTimer);
    await Promise.allSettled([...this.draining, ...this.mediaJobs.sweeps, ...Array.from(this.active.values(), (run) => run.promise)]);
  }
  context(p, t) {
    return taskContext(p, t);
  }
  async run(snapshot, key, signal, lease) {
    const t = getTask(snapshot, key);
    // Fence partial provider writes, failures and final outputs against the
    // same attempt and artist revision inside the SQLite write transaction.
    const change = (edit) => this.repo.change(snapshot.id,
      (p) => edit(p, getTask(p, key)),
      (p) => ownsClaim(p, snapshot, t),
    );
    try {
      assertTaskAllowed(snapshot, t);
      const context = this.context(snapshot, t);
      if (!change((p, current) => {
        current.context = context;
        if (!t.remote?.id) log(p, 'tool', 'Harness 已校验角色、依赖和输入。', key);
      })) return;
      const update = await this.action(snapshot, t, change, signal, lease);
      if (update) change((p, current) => {
        update(p, current);
        if (current.op === 'parse' && done(current)) {
          const notes = (p.sceneFeedback || []).filter(row => row.target === 'initial');
          if (notes.length) p.spec.sceneNotes = initialNotes(p, notes);
          recordSceneProgress(p, 'layout-queued', '场景要求已就绪，正在等待地编搭建占位场景。', { taskKey: 'layout' });
        }
        if (current.role === 'scene' && !this.sceneProduction.editorBusy.has(p.id)) finishPause(p);
        recompute(p);
      });
    } catch (error) {
      change((p, current) => {
        if (this.closed) {
          current.status = 'queued';
          recompute(p);
          return;
        }
        current.error = String(error.message || error).slice(0, 650);
        current.status = [403, 409, 422, 503].includes(error.status) ? 'blocked' : 'failed';
        if (current.role === 'scene') {
          if (current.op === 'feedback') {
            const row = p.sceneFeedback.find(row => row.id === current.feedbackId);
            row.status = 'failed';
            row.error = current.error;
          }
          if (p.sceneProgress?.stage !== 'failed' || p.sceneProgress?.taskKey !== key)
            recordSceneProgress(p, 'failed', current.error, { taskKey: key, failedStage: current.op });
          if (!this.sceneProduction.editorBusy.has(p.id)) finishPause(p);
        }
        log(p, 'error', current.error, key);
        recompute(p);
      });
    }
  }
  async action(p, t, change, signal, lease) {
    switch (t.role) {
      case 'main':
        return runPlanningTask(p, t, this.search, this.env);
      case 'art':
        return this.modelAgent.execute(p, t, change, signal, lease);
      case 'scene':
        return this.sceneProduction.execute(p, t, change);
      default:
        throw problem(403, '未注册的角色。');
    }
  }

  resolve(id, input) {
    const project = resolveMatch(this.repo, id, input);
    this.kick();
    return project;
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
      if (t.viewAngle && !canClaimTask(p, { ...t, status: 'queued' }))
        throw problem(409, '该视图已被替换，请在当前主图上重新补图。');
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
      if (t.op === 'feedback') {
        const row = p.sceneFeedback.find(row => row.id === t.feedbackId);
        row.status = 'queued';
        delete row.error;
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
  reviewModel(id, input, options) {
    const result = reviewModel(this.repo, id, input, this.env, options);
    return this.wakeAfterModelChange(result);
  }

  takeOverModel(id, input, options) {
    const result = takeOverModel(this.repo, id, input, this.env, options);
    return this.wakeAfterModelChange(result, () => this.releaseAssetRuns(id, input.assetKey));
  }

  wakeAfterModelChange(result, onCommit) {
    const wake = project => {
      onCommit?.();
      this.kick();
      return project;
    };
    return result instanceof Promise ? result.then(wake) : wake(result);
  }

  replaceFailedAsset(id, input) {
    return this.wakeAfterModelChange(replaceFailedAsset(this.repo, id, input));
  }

  usesEditor(project) {
    return this.sceneProduction.usesEditor(project);
  }

  withEditor(id, work) {
    return this.sceneProduction.withEditor(id, work);
  }

  controlScene(id, input) {
    return controlScene(this.sceneProduction, id, input);
  }

  submitSceneFeedback(id, input) {
    return this.sceneProduction.submitFeedback(id, input);
  }

  editEngine(id, input) {
    return this.sceneProduction.editEngine(id, input);
  }

  manualScene(id, input) {
    return this.sceneProduction.manualScene(id, input);
  }

  approve(id, input) {
    return this.sceneProduction.approve(id, input);
  }
}
