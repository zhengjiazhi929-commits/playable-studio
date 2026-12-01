import { visualBinding } from '../capabilities/mcp/client/scene-projection.mjs';
import { sameModelMount } from '../capabilities/mcp/client/scene-state.mjs';
import { inspectBatch, protectArtistEdits } from './scene-inspection.mjs';
import { createHash } from 'node:crypto';
import { recordSceneProgress } from '../agents/level-design/progress.mjs';
import { problem } from '../core/errors.mjs';
import { log } from '../core/events.mjs';
import { finishTask, getTask, recompute } from '../core/task-state.mjs';
import { appliedFeedback, controlState, finishPause, priorControl, rememberControl, validateControl } from './scene-control.mjs';

const bindingMismatch = () => problem(409, '无法核实上次同步的模型绑定，请核对编辑器中的模型。', 'SCENE_BINDING_MISMATCH');

function verifiedFile(repo, url, mime) {
  const file = repo.file(url);
  if (file.mime !== mime || '/files/' + createHash('sha256').update(file.bytes).digest('hex') !== url)
    throw bindingMismatch();
  return file.bytes;
}

function localHandover(repo, project, scene) {
  const receipt = project.engineReceipt;
  let saved = project.syncedBindings;
  if (saved && (saved.engineVersion !== receipt.engineVersion || saved.sceneVersion !== receipt.sceneVersion))
    return { scene };
  if (!saved && receipt.sceneVersion < scene.version) {
    const approval = repo.approval(project.id, receipt.sceneVersion);
    if (approval) {
      saved = JSON.parse(verifiedFile(repo, approval.sceneUrl, 'application/json'));
      if (saved.version !== receipt.sceneVersion) throw bindingMismatch();
    } else {
      // Legacy syncs recorded only the revision. Allow an earlier version of
      // this slot's registered model, or a model explicitly approved for it.
      const cards = new Map(repo.cards().map(card => [card.id + '@' + card.version, card]));
      const verified = new Set();
      const acceptPreviousBinding = (item, slot) => {
        const asset = project.spec.assets.find(asset => asset.id === slot.assetKey);
        if (!asset) return false;
        if (item.modelUrl === null && item.assetVersion === null) return true;
        const old = cards.get(item.assetVersion);
        if (!old || old.url !== item.modelUrl) return false;
        const current = cards.get(slot.assetVersion);
        const earlier = current?.id === old.id && current.url === slot.modelUrl && old.version < current.version;
        const reviewed = asset.modelReviewHistory?.some(entry => ['approve', 'adopt'].includes(entry.decision) &&
          entry.output?.id === old.id && entry.output.version === old.version && entry.output.url === old.url);
        if (!earlier && !reviewed) return false;
        if (!verified.has(old.url)) {
          verifiedFile(repo, old.url, 'model/gltf-binary');
          verified.add(old.url);
        }
        return true;
      };
      return { scene, acceptPreviousBinding };
    }
  }
  if (!saved) return { scene };
  const byId = new Map(saved.objects.map(slot => [slot.id, slot]));
  if (byId.size !== scene.objects.length) throw bindingMismatch();
  return { scene: { ...scene, objects: scene.objects.map(slot => {
    const previous = byId.get(slot.id);
    if (!previous || (previous.assetKey && previous.assetKey !== slot.assetKey)) throw bindingMismatch();
    // A locally updated GLB/card may already have a new pivot or scale.
    // Check the editor against the saved binding for its own revision.
    const { assetCard, modelMount, initialVisible, ...fields } = slot;
    return { ...fields, ...visualBinding(previous) };
  }) } };
}

function preserveLocalBindings(p, snapshot, live) {
  p.syncedBindings = {
    engineVersion: live.receipt.engineVersion, sceneVersion: live.receipt.sceneVersion,
    objects: live.scene.objects.map(visualBinding),
  };
  // Adopt editable transforms while keeping the slot metadata and appearance
  // owned by local production, which may have advanced since the last sync.
  const byId = new Map(live.scene.objects.map(o => [o.id, o]));
  let different = false;
  const objects = snapshot.scene.objects.map(slot => {
    const observed = byId.get(slot.id);
    const { x, z, rotation, engineTransform } = observed;
    if (slot.modelUrl !== observed.modelUrl || slot.assetVersion !== observed.assetVersion ||
        !sameModelMount(observed.modelMount, visualBinding(slot).modelMount)) different = true;
    const positions = new Map(observed.anchors.map(a => [a.id, a.position]));
    return { ...slot, x, z, rotation, engineTransform,
      ...(typeof observed.initialVisible === 'boolean' && {initialVisible:observed.initialVisible}),
      anchors: slot.anchors.map(a => ({ ...a, position: positions.get(a.id) })) };
  });
  p.scene = { ...snapshot.scene, version: live.scene.version, camera: live.scene.camera, light: live.scene.light, objects };
  if (different) {
    p.scene.version++;
    p.witness = null;
  }
}

function reconcileHandover(production, p, snapshot, live, managed) {
  const intent = snapshot.pendingSceneEdit;
  const interrupted = intent?.taskKey && getTask(p, intent.taskKey);
  if (live) {
    const pendingStage = p.sceneRepair?.status !== 'resolved' && p.sceneRepair?.stage;
    production.applyEngineResult(p, live);
    p.engineManaged = managed;
    if (!managed) preserveLocalBindings(p, snapshot, live);
    protectArtistEdits(p,snapshot.scene);
    const layout = getTask(p, 'layout');
    if (layout && !snapshot.scene) {
      if (live.lastRequestId !== intent?.requestKey)
        throw problem(409, '引擎未确认中断的初版布局请求。请打开并保存对应项目场景后再交回。');
      finishTask(p, layout);
      p.grayboxWitness = { ...live.witness, scenePath: live.receipt.scenePath, recovered: true };
      for (const row of p.sceneFeedback || []) {
        if (!layout.initialFeedbackIds?.includes(row.id)) continue;
        row.status = 'included';
        row.resultVersion = p.scene.version;
      }
    }
    if (interrupted?.op === 'feedback' && live.lastRequestId === intent.requestKey) {
      const row = p.sceneFeedback.find(row => row.id === interrupted.feedbackId);
      row.resolvedBy = 'manual-handover';
      appliedFeedback(p, row);
      finishTask(p, interrupted);
    }
    const check = getTask(p, 'check');
    if (check && ['done', 'blocked', 'failed'].includes(check.status)) {
      check.status = 'queued';
      check.error = null;
    }
    if (layout && (pendingStage === 'graybox' || p.scene.objects.some(o => !o.modelUrl)))
      inspectBatch(p,production.repo,layout,'graybox');
    else if (pendingStage === 'final' && check) production.recordSceneCheck(p,check);
  } else if (intent && !p.scene) {
    // Reading a valid, empty editor proves that the interrupted first write
    // did not initialize it. Retry layout under the original request identity.
    delete p.pendingSceneEdit;
    recordSceneProgress(p, 'layout-queued', '编辑器中尚无灰盒，正在等待重新搭建。', { taskKey: 'layout' });
  }
  if (interrupted && ['blocked', 'failed'].includes(interrupted.status)) {
    interrupted.status = 'queued';
    interrupted.error = null;
    if (interrupted.op === 'feedback') {
      const row = p.sceneFeedback.find(row => row.id === interrupted.feedbackId);
      row.status = 'queued';
      delete row.error;
    }
  }
}

export async function controlScene(production, id, input) {
  const action = input.action;
  if (!['pause', 'resume', 'adopt'].includes(action)) throw problem(400, '未知地编接管操作。');
  const snapshot = production.repo.get(id);
  if (priorControl(snapshot, input)) return snapshot;
  validateControl(snapshot, input);
  if (snapshot.sceneControl?.state === 'paused' && production.editorBusy.has(id))
    throw problem(409, '正在从编辑器读取美术交回的场景，请等待本次操作完成。');
  if (action === 'pause') {
    return production.repo.change(id, p => {
      const state = controlState(p);
      if (!state.paused) {
        state.paused = true;
        state.revision++;
        state.state = 'pausing';
        log(p, 'manual', '已请求暂停地编，等待当前批次完成。');
        if (p.status === 'complete') p.status = 'running';
        if (!production.editorBusy.has(id)) finishPause(p);
        recompute(p);
      }
      rememberControl(p, input);
    });
  }
  if (snapshot.sceneControl?.state === 'pausing') throw problem(409, '当前地编批次尚未完成。');
  if (!snapshot.sceneControl?.paused) {
    if (action === 'adopt') throw problem(409, '请先暂停地编，再交回手调场景。');
    return production.repo.change(id, p => rememberControl(p, input));
  }
  const intent = snapshot.pendingSceneEdit;
  const source = snapshot.scene || intent?.expected;
  const managed = production.usesEditor(snapshot);
  const commit = live => production.repo.change(id, p => {
    if (p.sceneControl?.state !== 'paused' || p.sceneControl.revision !== snapshot.sceneControl.revision ||
        p.scene?.version !== snapshot.scene?.version) throw problem(409, '接管期间场景状态已变化。');
    reconcileHandover(production, p, snapshot, live, managed);
    const state = controlState(p);
    state.state = 'running';
    state.paused = false;
    state.revision++;
    rememberControl(p, input);
    log(p, 'manual', live ? '已读取并采用引擎中保存的手调现场，地编从该版本继续。' : '地编从当前工作台场景继续。');
    if (live) recordSceneProgress(p, 'adopted', '已取回手调场景与目标镜头。');
    recompute(p);
    if (p.status === 'review' && p.reviewedVersion === p.scene?.version &&
        production.repo.approval(id, p.reviewedVersion)) p.status = 'complete';
  });
  if (!source || (!managed && !snapshot.engineReceipt)) {
    const p = commit(null);
    production.wakeScheduler();
    return p;
  }
  return production.withEditor(id, async () => {
    const run = (scene, options = {}) => production.runEditorLocked(snapshot, { ...snapshot, scene }, 'adopt', options);
    const { scene, acceptPreviousBinding } = managed ? { scene: source } : localHandover(production.repo, snapshot, source);
    let live;
    try {
      live = await run(scene, { acceptPreviousBinding });
    } catch (error) {
      // An interrupted batch may already have bound the approved appearance
      // in the engine before its local transaction committed.
      if (error.code === 'SCENE_NOT_INITIALIZED' && !snapshot.scene && !snapshot.engineReceipt)
        return commit(null);
      if (!managed && error.status === 409 && /未提供.*工具/.test(error.message))
        throw problem(409, '当前编辑器桥缺少读取现场或截图工具。请接入支持这两项的桥，再交回已保存的场景。');
      const expected = intent?.expected;
      if (!managed || !snapshot.scene || !expected || error.code !== 'SCENE_BINDING_MISMATCH') throw error;
      live = await run({ ...expected, version: snapshot.scene.version });
    }
    return commit(live);
  }, { handover: true });
}
