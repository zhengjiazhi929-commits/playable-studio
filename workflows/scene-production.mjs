import { createHash } from 'node:crypto';
import { isOfflinePlacementHint, localFeedbackPatch } from '../agents/level-design/local-feedback.mjs';
import { prepareLayout } from '../agents/level-design/layout.mjs';
import { checkPatch, runSceneAgent, verifyEngineRevision } from '../agents/level-design/edit-scene.mjs';
import { patchScene, replaceAppearance, layoutConflicts } from '../capabilities/tools/scene/tools.mjs';
import { auditScene, stageWitness, sealApproval } from '../review/scene-review.mjs';
import { engineEnvironment } from '../capabilities/mcp/client/project-engine.mjs';
import { recordSceneProgress } from '../agents/level-design/progress.mjs';
import { sceneEditScope } from '../core/tool-policy.mjs';
import { appliedFeedback, enqueueFeedback, finishPause, initialNotes } from './scene-control.mjs';
import { problem } from '../core/errors.mjs';
import { log } from '../core/events.mjs';
import { addArtifact, assetRow, completeWith, getTask, hasSceneClaim, ownsClaim, recompute } from '../core/task-state.mjs';

function localAdjustment(scene, feedback, scope, spec) {
  const patch = localFeedbackPatch(scene, feedback, scope.ids);
  if (!patch) return {};
  try {
    return { scene: checkPatch(scene, patch, scope, spec) };
  } catch (error) {
    if (error.code !== 'SCENE_EDIT_REJECTED') throw error;
    return { reason: error.message, ids: patch.changes.map(slot => slot.id) };
  }
}

export class SceneProduction {
  constructor(repo, env, wakeScheduler) {
    this.repo = repo;
    this.env = env;
    this.wakeScheduler = wakeScheduler;
    this.editorBusy = new Set();
  }

  async execute(p, t, change) {
    const repo = this.repo;
    const a = assetRow(p, t);
    const onProgress = (stage, label, details) => change?.(s =>
      recordSceneProgress(s, stage, label, { ...details, taskKey: t.key }));
    switch (t.op) {
      case 'layout': {
        const notes = (p.sceneFeedback || []).filter(row => row.target === 'initial' && row.status === 'queued');
        const spec = { ...p.spec, sceneNotes: initialNotes(p, notes) };
        const deferred = new Set(p.mode === 'local' ? notes.map(row => row.feedback).filter(text => !isOfflinePlacementHint(text)) : []);
        const layoutSpec = deferred.size ? { ...spec, sceneNotes: spec.sceneNotes.filter(text => !deferred.has(text)) } : spec;
        const initialApplied = new Set();
        const needsManual = new Map();
        change?.((s, j) => { j.initialFeedbackIds = notes.map(row => row.id); });
        const update = await prepareLayout({ ...p, spec: layoutSpec }, t, {
          env: this.env, repo, onProgress,
          refineLocalScene: scene => {
            if (p.mode !== 'local') return scene;
            const ids = scene.objects.map(o => o.id);
            for (const row of notes) {
              const result = localAdjustment(scene, row.feedback, { ids }, spec);
              if (result.scene) {
                scene = result.scene;
                initialApplied.add(row.id);
              } else if (result.reason) needsManual.set(row.id, result);
              else if (deferred.has(row.feedback)) {
                const mentioned = scene.objects.filter(o => row.feedback.includes(o.name.replace(/\s+\d+$/, '')));
                needsManual.set(row.id, { reason: '请根据这条布局意见确认并手调摆放。', ids: mentioned.length ? mentioned.map(o => o.id) : ids });
              }
            }
            return scene;
          },
          usesEditor: this.usesEditor(p),
          buildInEditor: scene => this.editorRun(p, { ...p, spec, scene }, 'build', {
            requestId: 'layout-' + p.id + '-' + (p.spec.revision || 1), onProgress,
          }, t),
        });
        return (s, j) => {
          update(s, j);
          if (j.status !== 'done') return;
          delete s.pendingSceneEdit;
          s.spec.sceneNotes = initialNotes(s, notes);
          for (const row of s.sceneFeedback || []) {
            if (!notes.some(note => note.id === row.id)) continue;
            row.status = initialApplied.has(row.id) ? 'applied' : 'included';
            row.resultVersion = s.scene.version;
            const manual = needsManual.get(row.id);
            if (manual) {
              Object.assign(row, { target: 'scene', status: 'manual', error: manual.reason, editableIds: manual.ids });
              delete row.resultVersion;
            }
          }
        };
      }
      case 'feedback': {
        const row = p.sceneFeedback.find(row => row.id === t.feedbackId);
        let live, local;
        if (this.usesEditor(p)) {
          live = await this.editorRun(p, p, 'feedback', { ...row, requestId: row.id, onProgress }, t);
        } else {
          const scope = sceneEditScope(p.scene.objects, { ...row, mode: 'feedback' });
          const adjustment = localAdjustment(p.scene, row.feedback, scope, p.spec);
          local = adjustment.scene;
          if (!local) return completeWith(s => {
            const row = s.sceneFeedback.find(item => item.id === t.feedbackId);
            row.status = 'manual';
            if (adjustment.reason) row.error = adjustment.reason;
            log(s, 'feedback', '该意见需要美术在工作台内手调。', t.key);
          });
        }
        return completeWith((s, j) => {
          if (s.scene?.version !== p.scene.version) throw problem(409, '处理反馈期间场景版本已更新。');
          if (live) this.applyEngineResult(s, live);
          else {
            s.scene = { ...local, version: s.scene.version + 1 };
            s.witness = null;
            s.reviewedVersion = null;
          }
          appliedFeedback(s, s.sceneFeedback.find(item => item.id === j.feedbackId));
          recordSceneProgress(s, 'feedback-applied', '已按美术意见调整场景。', { taskKey: j.key });
        });
      }
      case 'place': {
        const resolved = a.output || a.match;
        if (!resolved.url) throw problem(422, '没有可用的模型版本。');
        const appearance = { modelUrl: resolved.url, assetVersion: resolved.id + '@' + resolved.version };
        let live;
        if (this.usesEditor(p)) {
          const scene = replaceAppearance(p.scene, a.id, appearance, p.scene.version);
          // The engine assigns the next local revision when it returns the observed scene.
          live = await this.editorRun(p, { ...p, scene: { ...scene, version: p.scene.version } }, 'build', {
            requestId: 'place-' + a.id + '-' + appearance.assetVersion + '-' + p.scene.version, onProgress,
          }, t);
        }
        return completeWith((s, j) => {
          if (live) {
            if (s.scene.version !== p.scene.version) throw problem(409, '模型绑定期间场景已更新，请重试。');
            this.applyEngineResult(s, live);
          } else s.scene = replaceAppearance(s.scene, j.assetKey, appearance, s.scene.version);
          recordSceneProgress(s, 'model-placed', a.name + ' 已绑定到场景实例。', { taskKey: j.key });
          log(s, 'scene', '仅替换 ' + a.name + ' 的外观，保留实例位置、朝向和锚点。', j.key);
        });
      }
      case 'check': {
        auditScene(p, repo);
        const live = this.usesEditor(p) ? await this.editorRun(p, p, 'adopt', { onProgress }, t) : null;
        return completeWith((s, j) => {
          if (s.scene?.version !== p.scene.version) throw problem(409, '场景已更新，请重新执行核对。');
          if (live) this.applyEngineResult(s, live);
          this.recordSceneCheck(s, j);
          recordSceneProgress(s, 'checked', '场景资产与摆放核对完成。', { taskKey: j.key });
        });
      }
      default:
        throw problem(403, '未知场景制作任务。');
    }
  }
  usesEditor(p) {
    return p.engineManaged ?? Boolean(p.mode === 'connected' && engineEnvironment(this.env, p).STUDIO_ENGINE_MCP_URL && !p.scene);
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
  async withEditor(id, work, { claimed = false, handover = false } = {}) {
    const p = this.repo.get(id);
    if (this.editorBusy.has(id) || (!claimed && hasSceneClaim(p)))
      throw problem(409, '该场景正在执行地编操作，请稍后重试。');
    if (p.sceneControl?.paused && !claimed && !handover)
      throw problem(409, '地编已暂停，请在继续制作后执行本次操作。');
    this.editorBusy.add(id);
    try {
      return await work();
    } finally {
      this.editorBusy.delete(id);
      this.settlePause(id);
      this.wakeScheduler();
    }
  }
  settlePause(id) {
    const state = this.repo.get(id);
    if (state.sceneControl?.state === 'pausing' && !this.editorBusy.has(id) && !hasSceneClaim(state))
      this.repo.change(id, finishPause);
  }
  editorRun(snapshot, project, mode, options, claimedTask) {
    return this.withEditor(project.id,
      () => this.runEditorLocked(snapshot, project, mode, options, claimedTask),
      { claimed: Boolean(claimedTask) });
  }
  runEditorLocked(snapshot, project, mode, options, claimedTask) {
    const expected = snapshot.scene?.version ?? null;
    const assertCurrent = () => {
      const current = this.repo.get(project.id);
      if (claimedTask && !ownsClaim(current, snapshot, claimedTask))
        throw problem(409, '制作任务已更新，请使用当前版本。');
      if ((current.scene?.version ?? null) !== expected)
        throw problem(409, '工作台场景已更新，请从最新版本重新执行。');
    };
    const onProgress = options.onProgress || ((stage, label, details) => {
      assertCurrent();
      this.repo.change(project.id, s => recordSceneProgress(s, stage, label, details));
    });
    return runSceneAgent({ environment: this.env, project, repo: this.repo, mode, taskKey: claimedTask?.key,
      ...options, assertCurrent, onProgress });
  }
  applyEngineResult(p, live) {
    delete p.pendingSceneEdit;
    p.engineManaged = true;
    p.scene = live.scene;
    p.engineReceipt = live.receipt;
    p.witness = live.witness;
    p.reviewedVersion = null;
    if (p.status === 'complete') p.status = 'review';
  }
  submitFeedback(id, input) {
    const p = enqueueFeedback(this.repo, id, input, project => this.usesEditor(project));
    this.wakeScheduler();
    return p;
  }

  async editEngine(id, body) {
    const p = this.repo.get(id),
      mode = body.mode;
    if (mode === 'feedback' && (!['review', 'complete'].includes(p.status) || p.sceneControl?.paused))
      return this.submitFeedback(id, body);
    if (!p.scene || p.scene.version !== body.version) throw problem(409, '请使用当前场景版本。');
    if (!['feedback', 'adopt', 'build'].includes(mode)) throw problem(400, '未知场景操作。');
    if (!['review', 'complete'].includes(p.status))
      throw problem(409, '请在模型到位并完成场景核对后提交镜头修改。');
    const { feedback, editableIds, lockedIds, allowCamera, allowLight } = body;
    if (mode === 'feedback' && (typeof feedback !== 'string' || !feedback.trim() || feedback.length > 3000))
      throw problem(400, '请提供具体的美术反馈。');
    const requestId = createHash('sha256')
      .update(
        JSON.stringify([
          id,
          p.scene.version,
          mode,
          feedback,
          editableIds,
          lockedIds,
          allowCamera,
          allowLight,
        ]),
      )
      .digest('hex');
    return this.withEditor(id, async () => {
      const live = await this.runEditorLocked(p, p, mode, {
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
        recordSceneProgress(current, 'checked', '已核对新版本场景与目标镜头。');
        log(
          current,
          'engine',
          mode === 'feedback'
            ? '地编已按反馈完成调整，等待美术查看新镜头。'
            : '已从引擎保存当前场景与目标镜头。',
          undefined,
          { mode, feedback, requestId },
        );
        if (mode === 'adopt' && !current.sceneControl?.paused)
          sealApproval(
            current,
            this.repo,
            { version: current.scene.version, witnessUrl: live.witness.url },
            { engineRequired: true },
          );
      });
    });
  }
  manualScene(id, body) {
    if (this.editorBusy.has(id)) throw problem(409, '该场景正在执行引擎操作。');
    return this.repo.change(id, (p) => {
      if (hasSceneClaim(p) || p.sceneControl?.state === 'pausing') throw problem(409, '当前地编批次尚未完成。');
      if (body.adopt && p.sceneControl?.paused) throw problem(409, '请交回手调场景后再验收。');
      if (!p.scene) throw problem(409, '场景尚未生成。');
      if (this.usesEditor(p))
        throw problem(409, '此项目由引擎保存场景，请先暂停地编，在编辑器中手调并保存后交回场景。');
      const row = body.feedbackId === undefined ? null : p.sceneFeedback?.find(r => r.id === body.feedbackId);
      if (body.feedbackId !== undefined && row?.status !== 'manual')
        throw problem(409, '没有对应的待人工调整意见。');
      if (body.keepCurrent === true) {
        if (!row || body.version !== p.scene.version || body.changes?.length || body.camera || body.light || body.adopt)
          throw problem(409, '请针对当前版本的一条待处理意见，单独确认保留现有摆放。');
        row.resolvedBy = 'artist-kept-layout';
        appliedFeedback(p, row);
        recompute(p);
        this.wakeScheduler();
        return;
      }
      let updated;
      if (row) {
        if (body.version !== p.scene.version) throw problem(409, '请使用当前场景版本。');
        const scope = sceneEditScope(p.scene.objects, { ...row, mode: 'feedback' });
        const patch = { changes: body.changes || [], camera: body.camera, light: body.light };
        const scene = checkPatch(p.scene, patch, scope, p.spec);
        if (JSON.stringify(scene) === JSON.stringify(p.scene)) throw problem(422, '请提交本次反馈对应的手调内容。');
        updated = { ...scene, version: p.scene.version + 1 };
      } else updated = patchScene(p.scene, body.version, body.changes);
      if (updated !== p.scene) {
        p.scene = updated;
        p.reviewedVersion = null;
        p.witness = null;
        const t = getTask(p, 'check');
        if (['complete', 'review'].includes(p.status)) {
          this.recordSceneCheck(p, t);
          p.status = 'review';
        } else if (t && ['done', 'blocked', 'failed'].includes(t.status)) {
          t.status = 'queued';
          t.error = null;
          recompute(p);
          this.wakeScheduler();
        }
        if (row) {
          appliedFeedback(p, row);
          recompute(p);
          this.wakeScheduler();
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
    if (snapshot.sceneControl?.paused) throw problem(409, '请先交回手调场景后再验收。');
    const seal = () =>
      this.repo.change(id, (p) => {
        if (p.sceneControl?.paused) throw problem(409, '地编接管期间不能验收。');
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
