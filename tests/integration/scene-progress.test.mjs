import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStudio } from '../../apps/api/server.mjs';
import { task } from '../../core/task-state.mjs';
import { packPng } from '../../capabilities/tools/model-production/preview.mjs';
import { makeModel } from '../../capabilities/tools/model-production/tools.mjs';
import { renderGrayboxOverview } from '../../capabilities/tools/scene/graybox-preview.mjs';

const oven = { id: 'oven', name: '烤箱', kind: 'oven', instances: 1, parts: ['body'] };
const scenePath = 'assets/scenes/Kitchen.scene';

// Start at the parsed scene specification while the model is still unavailable.
async function studio(t, env, mode, assets = [oven]) {
  const directory = await mkdtemp(join(tmpdir(), 'scene-progress-'));
  const app = createStudio({ directory, env });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { id } = app.harness.create({ title: '灰盒进度', brief: '放置烤箱', mode });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const endpoint = origin + '/api/projects/' + id;
  const readProject = async () => (await fetch(endpoint)).json();
  app.repo.change(id, p => {
    p.status = 'running';
    p.spec.assets = assets;
    p.tasks = [task('layout')];
  });
  app.harness.pump();
  async function waitFor(check) {
    let p;
    for (let i = 0; i < 300; i++) {
      p = await readProject();
      if (check(p)) return p;
      await delay(10);
    }
    assert.fail('未观察到预期场景状态：' + JSON.stringify({ progress: p.sceneProgress, tasks: p.tasks }));
  }
  return { ...app, id, origin, endpoint, waitFor };
}

test('正在连接、连接失败与实际摆放可分别读取；首版引擎截图在后续模型替换后仍可打开', async t => {
  const handshake = Promise.withResolvers(), edit = Promise.withResolvers(), capture = Promise.withResolvers();
  // Release pending responses even if an assertion about their visible status fails.
  t.after(() => { handshake.resolve(); edit.resolve(); capture.resolve(); });
  const frames = [70, 200].map(value => packPng(12, 12, Buffer.alloc(12 * 12 * 4, value), 'test'));
  let offline = true, scene = null, revision = 0, lastRequestId = null;
  const peer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const send = value => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (req.url === '/chat/completions') return send({ choices: [{ message: { tool_calls: [{
      type: 'function', function: { name: 'place_objects', arguments: '{"placements":[]}' },
    }] } }] });
    const reply = result => send({ jsonrpc: '2.0', id: body.id, result });
    if (body.method === 'initialize') {
      await handshake.promise;
      if (offline) return res.writeHead(503).end();
      return reply({ protocolVersion: '2025-03-26', serverInfo: { name: 'studio-scene-bridge' } });
    }
    if (body.method === 'notifications/initialized') return res.writeHead(202).end();
    if (body.method === 'tools/list') return reply({
      tools: ['art_read_scene', 'art_edit_scene', 'art_capture_camera'].map(name => ({ name })),
    });
    const { name, arguments: args } = body.params;
    if (name === 'art_edit_scene') {
      await edit.promise;
      if (args.initialize) scene = args.initialize;
      for (const appearance of args.appearances) Object.assign(scene.objects.find(o => o.id === appearance.id), appearance);
      revision++;
      lastRequestId = args.requestId;
    }
    const result = { projectId: args.projectId, scene, scenePath, engineVersion: String(revision), lastRequestId };
    if (name === 'art_capture_camera') {
      await capture.promise;
      result.image = { dataUrl: 'data:image/png;base64,' + frames[revision - 1].toString('base64') };
    }
    return reply({ structuredContent: result });
  });
  peer.listen(0, '127.0.0.1');
  await once(peer, 'listening');
  t.after(() => { peer.closeAllConnections(); return new Promise(resolve => peer.close(resolve)); });
  const address = 'http://127.0.0.1:' + peer.address().port;
  const app = await studio(t, {
    STUDIO_ENGINE_MCP_URL: address, STUDIO_MODEL_URL: address, STUDIO_MODEL_KEY: 'test', STUDIO_MODEL: 'scene',
  }, 'connected');
  const stage = name => app.waitFor(p => p.sceneProgress?.stage === name);

  const connecting = await stage('connecting');
  assert.equal(connecting.scene, null);
  assert.match(connecting.sceneProgress.label, /Cocos/);
  handshake.resolve();
  const failed = await app.waitFor(p => p.sceneProgress?.stage === 'failed' && p.tasks[0].status === 'failed');
  assert.equal(failed.sceneProgress.failedStage, 'connecting');
  assert.match(failed.sceneProgress.label, /503/);
  assert.ok(!failed.events.some(event => event.stage === 'connected'));
  assert.ok(!failed.grayboxWitness);

  offline = false;
  const retry = await fetch(app.endpoint + '/retry', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ taskKey: 'layout' }),
  });
  assert.equal(retry.status, 200);
  const applying = await stage('applying-layout');
  assert.ok(applying.events.some(event => event.stage === 'connected'));
  assert.equal(applying.sceneProgress.scenePath, scenePath);
  assert.ok(!applying.grayboxWitness);
  edit.resolve();
  assert.ok(!(await stage('capturing')).grayboxWitness);
  capture.resolve();

  const first = await stage('graybox-ready');
  assert.ok(first.scene.objects.every(object => object.modelUrl === null));
  assert.equal(first.grayboxWitness.source, 'engine');
  assert.equal(first.grayboxWitness.version, first.scene.version);
  assert.equal(first.grayboxWitness.engineVersion, first.engineReceipt.engineVersion);
  assert.equal(first.grayboxWitness.scenePath, scenePath);
  assert.equal(first.grayboxWitness.url, first.witness.url);

  const url = app.repo.saveFile(makeModel(oven), 'model/gltf-binary');
  app.repo.change(app.id, p => {
    p.spec.assets[0].output = { id: 'new-oven', version: 1, url };
    p.tasks.push(task('place', ['layout'], oven));
  });
  app.harness.pump();
  const placed = await app.waitFor(p => p.scene?.objects[0].modelUrl === url);
  assert.ok(placed.scene.version > first.scene.version);
  assert.notEqual(placed.witness.url, first.witness.url);
  assert.deepEqual(placed.grayboxWitness, first.grayboxWitness);
  const image = await fetch(app.origin + placed.grayboxWitness.url);
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), frames[0]);
});

test('工作台本地灰盒图可读取并与引擎和验收截图区分', async t => {
  const app = await studio(t, {}, 'local', [oven, { id: 'table', name: '餐桌', kind: 'table', instances: 1 }]);
  const p = await app.waitFor(project => project.sceneProgress?.stage === 'graybox-ready');
  assert.ok(!p.events.some(event => event.stage === 'connected' || event.stage === 'connecting'));
  assert.equal(p.grayboxWitness.source, 'local-layout');
  assert.equal(p.grayboxWitness.version, p.scene.version);
  assert.ok(!p.witness);
  const image = await fetch(app.origin + p.grayboxWitness.url);
  assert.equal(image.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await image.arrayBuffer());
  assert.deepEqual(bytes.subarray(0, 8), Buffer.from('89504e470d0a1a0a', 'hex'));
  assert.deepEqual(bytes, renderGrayboxOverview(p.scene));
  const moved = structuredClone(p.scene);
  moved.objects[1].z += 4;
  assert.notDeepEqual(bytes, renderGrayboxOverview(moved));
});
