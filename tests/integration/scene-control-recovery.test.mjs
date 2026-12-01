import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Harness } from '../../core/orchestrator.mjs';
import { getTask, task } from '../../core/task-state.mjs';
import { Repository } from '../../storage/database.mjs';
import { planScene } from '../../capabilities/tools/scene/tools.mjs';
import { makeReference } from '../../capabilities/tools/model-production/tools.mjs';

const spec = { assets: [{ id: 'oven', name: '烤箱', kind: 'oven', instances: 1 }], sceneNotes: ['保留过道'] };
const graybox = planScene(spec);

// Persist the two possible crash points around an acknowledged editor write,
// then reopen SQLite. The recovering harness can only read and capture.
async function restart(t, seed, observed) {
  const directory = await mkdtemp(join(tmpdir(), 'studio-scene-recovery-'));
  const calls = [];
  const image = { dataUrl: 'data:image/png;base64,' + makeReference().bytes.toString('base64') };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks));
    const send = result => res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    if (msg.method === 'initialize') return send({ protocolVersion: '2025-03-26' });
    if (msg.method === 'notifications/initialized') return res.writeHead(202).end();
    if (msg.method === 'tools/list') return send({ tools: ['art_read_scene', 'art_capture_camera'].map(name => ({ name })) });
    const { name } = msg.params;
    calls.push(name);
    const state = { projectId: 'room', scenePath: 'assets/Room.scene', engineVersion: 'e2', saved: true,
      scene: observed, lastRequestId: 'batch' };
    return send({ structuredContent: name === 'art_capture_camera' ? { ...state, image } : state });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const old = new Repository(directory);
  old.create({ id: 'room', title: 'Room', updatedAt: '2026-01-01', status: 'running', mode: 'connected',
    engineManaged: true, spec, events: [], artifacts: [], scene: null, sceneFeedback: [],
    sceneControl: { state: 'pausing', paused: true, revision: 1 }, ...seed });
  old.close();
  const repo = new Repository(directory);
  const h = new Harness(repo, { STUDIO_ENGINE_MCP_URL: 'http://127.0.0.1:' + server.address().port });
  // Inspect the next queued operation before a new production batch is launched.
  await h.settle();
  h.recover();
  t.after(async () => {
    repo.close();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  assert.equal(repo.get('room').sceneControl.state, 'paused');
  return { h, repo, calls };
}

for (const saved of [false, true]) {
  test('重启时首版灰盒请求' + (saved ? '已写入，只读取现场和镜头' : '尚未写入，交回后重新调度布局'), async t => {
    const expected = structuredClone(graybox);
    const { h, calls } = await restart(t, {
      tasks: [{ ...task('layout'), status: 'running', attempt: 1, initialFeedbackIds: ['first'] }],
      sceneFeedback: [{ id: 'first', target: 'initial', feedback: '保留过道', status: 'queued' }],
      pendingSceneEdit: { expected, requestKey: 'batch', taskKey: 'layout' },
    }, saved ? expected : null);
    const resume = { action: 'resume', expectedRevision: 1, requestId: 'resume-once' };
    const p = await h.controlScene('room', resume);
    assert.equal(p.sceneControl.state, 'running');
    assert.equal(p.pendingSceneEdit, undefined);
    assert.equal(getTask(p, 'layout').status, saved ? 'done' : 'queued');
    assert.equal(p.sceneFeedback[0].status, saved ? 'included' : 'queued');
    if (saved) {
      assert.equal(p.grayboxWitness.source, 'engine');
      assert.equal(p.grayboxWitness.engineVersion, 'e2');
      assert.deepEqual(p.scene.objects, expected.objects);
    } else assert.equal(p.scene, null);
    await h.controlScene('room', resume);
    assert.deepEqual(calls, saved ? ['art_read_scene', 'art_capture_camera'] : ['art_read_scene']);
  });
}

test('交回人工场景时确认崩溃前已生效的反馈，保留后续手调且不重复执行相对位移', async t => {
  const previous = structuredClone(graybox);
  const intended = structuredClone(previous);
  intended.objects[0].x++;
  const manual = structuredClone(intended);
  manual.objects[0].rotation = 35;
  const { h, calls } = await restart(t, {
    scene: previous,
    tasks: [{ ...task('layout'), status: 'done' },
      { ...task('feedback', ['layout']), key: 'feedback:move', feedbackId: 'move', status: 'running', attempt: 1 }],
    engineReceipt: { sceneVersion: 1, engineVersion: 'e1', scenePath: 'assets/Room.scene' },
    sceneFeedback: [{ id: 'move', taskKey: 'feedback:move', target: 'scene', status: 'queued', feedback: '烤箱往右挪' }],
    pendingSceneEdit: { expected: intended, requestKey: 'batch', taskKey: 'feedback:move' },
  }, manual);
  const p = await h.controlScene('room', { action: 'resume' });
  assert.equal(getTask(p, 'feedback:move').status, 'done');
  assert.equal(p.sceneFeedback[0].status, 'applied');
  assert.equal(p.scene.objects[0].x, intended.objects[0].x);
  assert.equal(p.scene.objects[0].rotation, 35);
  assert.deepEqual(calls, ['art_read_scene', 'art_capture_camera']);
});

for (const swapped of [false, true]) {
  test('本地同步项目交回手调现场时' + (swapped ? '拒绝编辑器中来源不明的模型' : '保留期间已获准的新模型'), async t => {
    const desired = structuredClone(graybox);
    desired.version = 4;
    Object.assign(desired.objects[0], { modelUrl: '/files/' + 'b'.repeat(64), assetVersion: 'oven@2' });
    const beforeSync = { id: 'oven--1', modelUrl: '/files/' + 'a'.repeat(64), assetVersion: 'oven@1' };
    const scene = structuredClone(desired);
    Object.assign(scene.objects[0], beforeSync, { x: 12 });
    if (swapped) scene.objects[0].modelUrl = '/files/' + 'c'.repeat(64);
    const { h, repo } = await restart(t, {
      mode: 'local', engineManaged: false, scene: desired, tasks: [{ ...task('layout'), status: 'done' }],
      engineReceipt: { sceneVersion: 3, engineVersion: 'e1', scenePath: 'assets/Room.scene' },
      syncedBindings: { sceneVersion: 3, engineVersion: 'e1', objects: [beforeSync] },
    }, scene);
    if (swapped) {
      await assert.rejects(h.controlScene('room', { action: 'resume' }), { code: 'SCENE_BINDING_MISMATCH' });
      assert.equal(repo.get('room').sceneControl.state, 'paused');
      assert.deepEqual(repo.get('room').scene, desired);
    } else {
      const p = await h.controlScene('room', { action: 'resume' });
      assert.equal(p.engineManaged, false);
      assert.equal(p.scene.objects[0].x, 12);
      assert.equal(p.scene.objects[0].modelUrl, desired.objects[0].modelUrl);
      assert.deepEqual(p.syncedBindings.objects, [beforeSync]);
      assert.equal(p.syncedBindings.engineVersion, 'e2');
      assert.ok(p.scene.version > p.engineReceipt.sceneVersion);
      assert.equal(p.witness, null);
    }
  });
}

test('工作台重新标定同一个 GLB 后，用旧版尺寸读回人工摆放，保留新尺寸待再次同步', async t => {
  const desired = structuredClone(graybox);
  const modelUrl = '/files/' + '9'.repeat(64);
  const oldMount = {position:[-1,0,0],scale:[1,1,1]};
  const currentMount = {position:[-2,0,0],scale:[2,2,2]};
  Object.assign(desired.objects[0], {modelUrl,assetVersion:'oven@1',modelMount:currentMount});
  desired.version = 4;
  const scene = structuredClone(desired);
  Object.assign(scene.objects[0], {modelMount:oldMount,x:8});
  const previous = {id:'oven--1',modelUrl,assetVersion:'oven@1',modelMount:oldMount};
  const {h} = await restart(t, {
    mode:'local', engineManaged:false, scene:desired, tasks:[{...task('layout'),status:'done'}],
    engineReceipt:{sceneVersion:3,engineVersion:'e1',scenePath:'assets/Room.scene'},
    syncedBindings:{sceneVersion:3,engineVersion:'e1',objects:[previous]},
  },scene);
  const result = await h.controlScene('room',{action:'resume'});
  assert.deepEqual(result.syncedBindings.objects,[previous]);
  assert.deepEqual(result.scene.objects[0].modelMount,currentMount);
  assert.equal(result.scene.objects[0].x,8);
  assert.ok(result.scene.version > result.engineReceipt.sceneVersion);
  assert.equal(result.witness,null);
});

for (const scenario of ['archive', 'catalog', 'reviewed-library', 'placeholder', 'wrong-library', 'wrong-hash', 'tampered-file', 'archive-mismatch']) {
  test('旧版同步凭据恢复手调现场：' + scenario, async t => {
    const oldBytes = Buffer.from('previous oven');
    const newBytes = Buffer.from('current oven');
    const url = bytes => '/files/' + createHash('sha256').update(bytes).digest('hex');
    const desired = structuredClone(graybox);
    desired.version = 4;
    Object.assign(desired.objects[0], { modelUrl: url(newBytes), assetVersion: 'room-oven@2' });
    const oldId = ['reviewed-library', 'wrong-library', 'archive'].includes(scenario) ? 'lib-spare' : 'room-oven';
    const oldCard = { id: oldId, version: 1, url: url(oldBytes) };
    const observed = structuredClone(desired);
    Object.assign(observed.objects[0], { modelUrl: oldCard.url, assetVersion: oldId + '@1', x: 11, name: 'editor metadata' });
    observed.objects[0].anchors[0].position = [1, 2, 3];
    if (scenario === 'placeholder') Object.assign(observed.objects[0], { modelUrl: null, assetVersion: null });
    if (scenario === 'wrong-hash') observed.objects[0].modelUrl = url(newBytes);
    const localSpec = structuredClone(spec);
    if (scenario === 'reviewed-library') localSpec.assets[0].modelReviewHistory = [{ decision: 'adopt', output: oldCard }];
    const { h, repo, calls } = await restart(t, {
      mode: 'local', engineManaged: false, scene: desired, spec: localSpec, tasks: [{ ...task('layout'), status: 'done' }],
      engineReceipt: { sceneVersion: 3, engineVersion: 'e1', scenePath: 'assets/Room.scene' },
    }, observed);
    repo.putCard({ id: 'room-oven', version: 2, url: repo.saveFile(newBytes, 'model/gltf-binary') });
    repo.putCard(oldCard);
    repo.saveFile(oldBytes, 'model/gltf-binary');
    if (scenario === 'tampered-file') await writeFile(join(repo.blobs, oldCard.url.slice(7)), 'corrupt');
    if (scenario.startsWith('archive')) {
      const archived = structuredClone(scenario === 'archive' ? observed : graybox);
      archived.version = 3;
      repo.putApproval({ projectId: 'room', sceneVersion: 3,
        sceneUrl: repo.saveFile(Buffer.from(JSON.stringify(archived)), 'application/json') });
    }
    const resume = h.controlScene('room', { action: 'resume' });
    if (['wrong-library', 'wrong-hash', 'tampered-file', 'archive-mismatch'].includes(scenario)) {
      await assert.rejects(resume, { code: 'SCENE_BINDING_MISMATCH' });
      assert.equal(repo.get('room').sceneControl.state, 'paused');
      assert.deepEqual(repo.get('room').scene, desired);
      assert.deepEqual(calls, ['art_read_scene']);
    } else {
      const result = await resume;
      assert.equal(result.sceneControl.state, 'running');
      assert.equal(result.scene.objects[0].x, 11);
      assert.equal(result.scene.objects[0].name, desired.objects[0].name);
      assert.deepEqual(result.scene.objects[0].anchors[0].position, [1, 2, 3]);
      assert.equal(result.scene.objects[0].assetVersion, 'room-oven@2');
      assert.equal(result.scene.objects[0].modelUrl, url(newBytes));
      assert.equal(result.syncedBindings.objects[0].modelUrl, observed.objects[0].modelUrl);
      assert.equal(result.witness, null);
      assert.deepEqual(calls, ['art_read_scene', 'art_capture_camera']);
    }
  });
}
