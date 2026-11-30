import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync } from 'fflate';
import { createStudio } from '../../apps/api/server.mjs';
import { localFeedbackPatch } from '../../agents/level-design/local-feedback.mjs';
import { planScene } from '../../capabilities/tools/scene/tools.mjs';

test('初版灰盒上的相对位移只执行一次；否定意见可由美术保留当前布局', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'initial-layout-feedback-'));
  const app = createStudio({ directory, env:{} });
  t.after(async () => { await app.close(); await rm(directory, { recursive:true, force:true }); });
  const { id } = app.harness.create({ title:'布局', brief:'场景里放一个烤箱。' });
  const move = '把烤箱往右边挪一点', negative = '请不要把烤箱放右边';
  app.harness.submitSceneFeedback(id, { feedback:move, requestId:'move' });
  app.harness.submitSceneFeedback(id, { feedback:negative, requestId:'negative' });
  app.harness.start(id);
  let p;
  for (let i = 0; i < 300; i++) {
    p = app.repo.get(id);
    if (p.scene) break;
    await delay(10);
  }
  assert.ok(p.scene);
  const baseline = planScene({ ...p.spec, sceneNotes:p.spec.sceneNotes.filter(text => text !== move && text !== negative) });
  const from = baseline.objects[0], to = p.scene.objects.find(o => o.id === from.id);
  assert.ok(Math.abs(Math.hypot(to.x - from.x, to.z - from.z) - 0.5) < 0.001);
  assert.ok(p.spec.sceneNotes.includes(negative));
  assert.equal(p.sceneFeedback.find(row => row.id === 'negative').status, 'manual');
  const kept = app.harness.manualScene(id, { version:p.scene.version, feedbackId:'negative', keepCurrent:true });
  assert.equal(kept.scene.version, p.scene.version);
  assert.equal(kept.sceneFeedback.find(row => row.id === 'negative').status, 'applied');
});

test('暂停期间模型制作继续；重启后按离线反馈移动选中的物件并交付 Unity 资产', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'scene-handover-'));
  let app, base;
  async function boot() {
    app = createStudio({ directory, env: {} });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
    base = 'http://127.0.0.1:' + app.server.address().port;
  }
  t.after(async () => { await app?.close(); await rm(directory, { recursive: true, force: true }); });
  async function api(path, method = 'GET', body, status = 200) {
    const response = await fetch(base + path, { method, headers: { 'content-type':'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  }
  await boot();
  const offline = await api('/api/projects', 'POST', { title:'无引擎', brief:'烤箱', engine:'unity', mode:'connected' }, 201);
  assert.equal(offline.engineManaged, false);
  assert.equal(app.harness.usesEditor({ mode: 'connected', engine: 'unity' }), false);
  const project = await api('/api/projects', 'POST', {
    title:'手调厨房', brief:'一张柜台，一台烤箱，炉门可独立打开。', engine:'unity',
  }, 201);
  const path = '/api/projects/' + project.id;
  const post = (op, body, code) => api(path + '/' + op, 'POST', body, code);
  async function waitFor(check) {
    let p;
    for (let i = 0; i < 300; i++) {
      p = await api(path);
      if (check(p)) return p;
      await delay(20);
    }
    assert.fail(JSON.stringify({ status:p.status, tasks:p.tasks.filter(t => !['done','skipped'].includes(t.status)).map(t => [t.key,t.status,t.error]), sceneControl:p.sceneControl, feedback:p.sceneFeedback }));
  }
  await post('scene-control', { action:'pause', requestId:'hold' });
  await post('start', {});
  let p = await waitFor(p => p.spec.assets.some(a => a.modelCandidate));
  assert.equal(p.scene, null);
  assert.equal(p.sceneControl.state, 'paused');
  const oven = p.spec.assets.find(a => a.kind === 'oven');
  const counter = p.spec.assets.find(a => a.kind === 'counter');
  if (counter.match.status === 'review') {
    const candidate = counter.match.candidates[0];
    await post('matches', { assetKey: counter.id, assetId: candidate.id, version: candidate.version });
  }
  await post('model-review', { assetKey:oven.id, version:oven.modelCandidate.version, decision:'approve' });
  await app.close();
  app = null;
  await boot();
  p = await api(path);
  assert.equal(p.sceneControl.state, 'paused');
  assert.equal(p.scene, null);
  await post('scene-control', { action:'resume', expectedRevision:p.sceneControl.revision, requestId:'continue' });
  p = await waitFor(p => p.status === 'review');
  const ovenSlot = p.scene.objects.find(o => o.assetKey === oven.id);
  const otherSlot = p.scene.objects.find(o => o.assetKey !== oven.id);
  const move = { feedback:'把烤箱往右挪一点', editableIds:[ovenSlot.id], version:p.scene.version, requestId:'oven-right' };
  const wanted = localFeedbackPatch(p.scene, move.feedback, move.editableIds).changes[0];
  await post('scene-feedback', move);
  p = await waitFor(p => p.status === 'review' && p.sceneFeedback.some(f => f.id === 'oven-right' && f.status === 'applied'));
  const moved = p.scene.objects.find(o => o.id === ovenSlot.id);
  assert.equal(moved.x, wanted.x);
  assert.equal(moved.z, wanted.z);
  assert.ok(Math.abs(Math.hypot(moved.x - ovenSlot.x, moved.z - ovenSlot.z) - 0.5) < 0.001);
  assert.deepEqual(p.scene.objects.find(o => o.id === otherSlot.id), otherSlot);
  assert.equal((await post('scene-feedback', move)).scene.version, p.scene.version);
  await post('scene-feedback', { ...move, feedback:'换目标', version:p.scene.version }, 409);
  await post('scene-feedback', { version:p.scene.version, feedback:'给这个镜头更轻快的构图', requestId:'camera-note', allowCamera:true });
  p = await waitFor(p => p.sceneFeedback.find(f => f.id === 'camera-note')?.status === 'manual');
  p = await api(path + '/scene', 'PATCH', { version:p.scene.version, feedbackId:'camera-note', camera:{ fov:p.scene.camera.fov + 2 } });
  p = await waitFor(p => p.status === 'review');
  assert.equal(p.sceneFeedback.find(f => f.id === 'camera-note').status, 'applied');
  const archive = await fetch(base + path + '/export');
  assert.equal(archive.status, 200);
  const zip = unzipSync(new Uint8Array(await archive.arrayBuffer()));
  assert.equal(JSON.parse(Buffer.from(zip['studio-export.json'])).engine, 'unity');
  assert.ok(zip['整场景.glb']);
  assert.ok(!zip['assets/scenes/Studio.scene']);
});
