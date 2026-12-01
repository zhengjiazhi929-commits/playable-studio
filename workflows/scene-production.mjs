import { inspectCharacterRig } from '../capabilities/tools/model-production/character-rig.mjs';
import { isCharacterAsset, requireRig, saveRigReport } from '../review/character-rig.mjs';
import { inspectBatch, closeRepairTicket, protectArtistEdits } from './scene-inspection.mjs';
import { assetCardFor } from './asset-cards.mjs';
import { placeObject, checkScene, proposeSpatialRepair, modelMount } from '../capabilities/tools/scene/spatial.mjs';
import { createHash } from 'node:crypto';
import { isOfflinePlacementHint, localFeedbackPatch } from '../agents/level-design/local-feedback.mjs';
import { prepareLayout } from '../agents/level-design/layout.mjs';
import { checkPatch, runSceneAgent, verifyEngineRevision } from '../agents/level-design/edit-scene.mjs';
import { patchScene, replaceAppearance } from '../capabilities/tools/scene/tools.mjs';
import { auditScene, stageWitness, sealApproval } from '../review/scene-review.mjs';
import { configuredEngineUrl } from '../capabilities/mcp/client/project-engine.mjs';
import { recordSceneProgress } from '../agents/level-design/progress.mjs';
import { sceneEditScope } from '../core/tool-policy.mjs';
import { appliedFeedback, enqueueFeedback, finishPause, initialNotes } from './scene-control.mjs';
import { problem } from '../core/errors.mjs';
import { log } from '../core/events.mjs';
import { assetRow, completeWith, finishTask, getTask, hasSceneClaim, ownsClaim, recompute } from '../core/task-state.mjs';

function localAdjustment(scene, feedback, scope, spec) {
  const patch = localFeedbackPatch(scene, feedback, scope.ids);
  if (!patch) return {};
  try {
    const proposed = checkPatch(scene, patch, scope, spec);
    const move = patch.changes[0];
    const target = proposed.objects.find(o => o.id === move.id);
    const placed = placeObject(scene, {id:target.id, preferred:[target.x,target.z], searchRadius:0}, spec);
    if (!placed.ok) return {reason:placed.issues.map(i => i.message).join('；'),ids:[target.id]};
    return {scene:{...proposed,objects:proposed.objects.map(o => o.id === target.id ? placed.object : o)}};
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
              const scope = sceneEditScope(scene.objects,{ mode:'feedback', editableIds:ids, feedback:row.feedback });
              const result = localAdjustment(scene, row.feedback, scope, spec);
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
          inspectBatch(s, repo, j, 'graybox');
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
        if (row.source === 'scene-check') return this.repairScene(p,t,row,onProgress);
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
          if (s.scene.objects.some(o => !o.modelUrl)) inspectBatch(s,repo,j,'graybox');
          recordSceneProgress(s, 'feedback-applied', '已按美术意见调整场景。', { taskKey: j.key });
        });
      }
      case 'place': {
        const resolved = a.output || a.match;
        if (!resolved.url) throw problem(422, '没有可用的模型版本。');
        if (isCharacterAsset(a)) {
          let inspected = p;
          if (!p.characterRigs?.find(row => row.assetKey === a.id)?.reports[resolved.url]) {
            const report = await inspectCharacterRig(repo.file(resolved.url).bytes);
            inspected = change(s => saveRigReport(s, a, resolved.url, report));
            if (!inspected) return;
          }
          requireRig(inspected, a, resolved.url);
        }
        const appearance = { modelUrl: resolved.url, assetVersion: resolved.id + '@' + resolved.version };
        const slots = p.scene.objects.filter(o => o.assetKey === a.id);
        const card = await assetCardFor(repo,p,a,resolved);
        let scene = replaceAppearance(p.scene, a.id, appearance, p.scene.version);
        for (const slot of slots) {
          const referenceSize = slot.referenceSize;
          const measured = referenceSize ? await assetCardFor(repo,p,a,resolved,{referenceSize}) : card;
          const calibrated = {...measured, calibrationSlotScale:slot.assetCard?.calibrationSlotScale ??
            slot.engineTransform?.scale ?? [1,1,1]};
          const target = scene.objects.find(o => o.id === slot.id);
          scene = {...scene,objects:scene.objects.map(o => o.id === slot.id ? {...target,assetCard:calibrated,
            modelMount:modelMount(calibrated), ...(referenceSize && {referenceSize})} : o)};
          // An approved hand placement owns the parent pose. Calibration changes the visual child only.
          if (slot.locked || slot.artistLocked) continue;
          const placed = placeObject(scene, {id:slot.id, ...(slot.placement || {}),
            preferred:[slot.x,slot.z]}, p.spec);
          if (!placed.ok) throw problem(422, placed.issues.map(i => i.message).join('；'), 'MODEL_PLACEMENT_FAILED');
          scene.objects = scene.objects.map(o => o.id === slot.id ? placed.object : o);
        }
        let live;
        if (this.usesEditor(p)) {
          // The engine assigns the next local revision when it returns the observed scene.
          live = await this.editorRun(p, { ...p, scene: { ...scene, version: p.scene.version } }, 'build', {
            requestId: 'place-' + a.id + '-' + appearance.assetVersion + '-' + p.scene.version + '-' + card.revision, onProgress,
            applySolvedScene:true, editableIds:slots.map(o => o.id),
            operations:Object.fromEntries(slots.map(o => [o.id,['move','rotate']])),
          }, t);
        }
        return completeWith((s, j) => {
          if (live) {
            if (s.scene.version !== p.scene.version) throw problem(409, '模型绑定期间场景已更新，请重试。');
            this.applyEngineResult(s, live);
          } else {
            if (s.scene.version !== p.scene.version) throw problem(409, '模型绑定期间场景已更新，请重试。');
            s.scene = {...scene,version:s.scene.version+1};
          }
          recordSceneProgress(s, 'model-placed', a.name + ' 已绑定到场景实例。', { taskKey: j.key });
          log(s, 'scene', a.name + ' 已按模型说明卡校准并绑定原场景实例。', j.key);
        });
      }
      case 'check': {
        auditScene(p, repo);
        const live = this.usesEditor(p) ? await this.editorRun(p, p, 'adopt', { onProgress }, t) : null;
        return (s, j) => {
          if (s.scene?.version !== p.scene.version) throw problem(409, '场景已更新，请重新执行核对。');
          if (live) this.applyEngineResult(s, live);
          if (this.recordSceneCheck(s, j)) {
            finishTask(s,j);
            recordSceneProgress(s, 'checked', '场景资产、摆放与动线核对完成。', { taskKey: j.key });
          }
        };
      }
      default:
        throw problem(403, '未知场景制作任务。');
    }
  }
  usesEditor(p) {
    return p.engineManaged ?? Boolean(p.mode === 'connected' && configuredEngineUrl(this.env, p.engine) && !p.scene);
  }
  recordSceneCheck(p, t) {
    return inspectBatch(p, this.repo, t, 'final', auditScene(p, this.repo));
  }
  async repairScene(p,t,row,onProgress) {
    const initial = checkScene(p.scene,p.spec);
    const scope = sceneEditScope(p.scene.objects,{...row,mode:'feedback'});
    const proposal = initial.ok ? null : proposeSpatialRepair(p.scene,p.spec,initial.issues,{
      lockedIds:row.lockedIds,editableIds:scope.ids});
    let solved = proposal?.ok && proposal.changedIds?.length ? proposal.scene : null;
    let live;
    if (solved) {
      const changes = solved.objects.flatMap(o => {
        const old = p.scene.objects.find(item => item.id === o.id);
        const delta = {};
        for (const key of ['x','z','rotation']) if (old[key] !== o[key]) delta[key] = o[key];
        if ((old.engineTransform?.y ?? 0) !== (o.engineTransform?.y ?? 0)) delta.y = o.engineTransform?.y ?? 0;
        return Object.keys(delta).length ? [{id:o.id,...delta}] : [];
      });
      checkPatch(p.scene,{changes},scope,p.spec);
      if (this.usesEditor(p)) live = await this.editorRun(p,{...p,scene:{...solved,version:p.scene.version}},
        'build',{applySolvedScene:true,editableIds:scope.ids,operations:row.operations,requestId:row.id,onProgress},t);
    }
    return completeWith((s,j) => {
      if (s.scene.version !== p.scene.version) throw problem(409,'场景版本已更新，请按当前版本复查。');
      if (live) this.applyEngineResult(s,live);
      else if (solved) {
        s.scene = {...solved,version:s.scene.version+1};
        s.witness = null;
        s.reviewedVersion = null;
      }
      const current = s.sceneFeedback.find(r => r.id === row.id);
      closeRepairTicket(s,current);
      const ok = row.checkpoint === 'graybox' ? inspectBatch(s,this.repo,j,'graybox') :
        this.recordSceneCheck(s,getTask(s,'check'));
      // After a final repair, the normal gate re-verifies the full current engine receipt.
      if (ok && row.checkpoint === 'final') getTask(s,'check').status = 'queued';
    });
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
    const { feedback, editableIds, lockedIds, allowCamera, allowLight, operations } = body;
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
          operations,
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
        operations,
        allowCamera,
        allowLight,
        requestId,
      });
      return this.repo.change(id, (current) => {
        if (current.scene?.version !== body.version) throw problem(409, '引擎操作期间工作台场景已更新。');
        this.applyEngineResult(current, live);
        const ok = this.recordSceneCheck(current, getTask(current, 'check'));
        if (!ok) { recompute(current); return; }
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
        if (row.source === 'scene-check' && !checkScene(p.scene,p.spec).ok)
          throw problem(422, '现场仍有未解决的空间问题，请调整后复查。');
        row.resolvedBy = 'artist-kept-layout';
        appliedFeedback(p, row);
        if (row.source === 'scene-check' && row.checkpoint === 'graybox')
          inspectBatch(p,this.repo,getTask(p,'layout'),'graybox');
        recompute(p);
        this.wakeScheduler();
        return;
      }
      let updated;
      if (row) {
        if (body.version !== p.scene.version) throw problem(409, '请使用当前场景版本。');
        const scope = sceneEditScope(p.scene.objects, { ...row, mode: 'feedback', manual:true });
        const patch = { changes: body.changes || [], camera: body.camera, light: body.light };
        const scene = checkPatch(p.scene, patch, scope, p.spec);
        if (JSON.stringify(scene) === JSON.stringify(p.scene)) throw problem(422, '请提交本次反馈对应的手调内容。');
        updated = { ...scene, version: p.scene.version + 1 };
      } else updated = patchScene(p.scene, body.version, body.changes);
      if (updated !== p.scene) {
        const before = p.scene;
        p.scene = updated;
        protectArtistEdits(p,before);
        p.reviewedVersion = null;
        p.witness = null;
        const t = getTask(p, 'check');
        if (row) appliedFeedback(p, row);
        if (['complete', 'review'].includes(p.status)) {
          if (this.recordSceneCheck(p, t)) p.status = 'review';
          else { recompute(p); this.wakeScheduler(); }
        } else if (t && ['done', 'blocked', 'failed'].includes(t.status)) {
          t.status = 'queued';
          t.error = null;
          recompute(p);
          this.wakeScheduler();
        }
        if ((p.scene.objects.some(o => !o.modelUrl) || p.sceneRepair?.stage === 'graybox' && p.sceneRepair.status !== 'resolved') && getTask(p,'layout')) {
          inspectBatch(p,this.repo,getTask(p,'layout'),'graybox');
        } else if (row?.source === 'scene-check' && row.checkpoint === 'final' && t) {
          this.recordSceneCheck(p,t);
        }
        if (row || p.sceneRepair) {
          recompute(p);
          this.wakeScheduler();
        }
        log(p, 'manual', '人工摆放已保存至场景 v' + p.scene.version + '。');
      }
      if (body.adopt && ['review','complete'].includes(p.status)) {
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
