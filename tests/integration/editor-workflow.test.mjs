import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeModel, makeReference } from '../../capabilities/tools/model-production/tools.mjs';
import { createStudio } from '../../apps/api/server.mjs';

for (const engine of ['cocos', 'unity']) test(engine + ' HTTP 全程：占位、途中反馈、人工接手、继续制作及最终验收', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'editor-workflow-'));
  const image = { dataUrl: 'data:image/png;base64,' + makeReference().bytes.toString('base64') };
  const asset = { id: 'counter', name: '柜台', kind: 'counter', instances: 2, parts: ['body'] };
  const table = { id: 'table', name: '餐桌', kind: 'table', instances: 1, parts: ['body'] };
  let scene = null,
    revision = 0,
    lastRequestId = null,
    imported = 0,
    planned = 0;
  const observed = [];
  const layoutInEngine = Promise.withResolvers();
  const releaseLayout = Promise.withResolvers();
  let initialNotes;
  const gateway = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const send = (value) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.url === '/embeddings')
      return send({ data: body.input.map((_, index) => ({ index, embedding: [1, 0] })) });
    if (req.url === '/chat/completions') {
      if (body.tools) {
        const content = body.messages.find(m => m.role === 'user').content;
        const input = JSON.parse(Array.isArray(content) ? content[0].text : content);
        if (planned === 0) initialNotes = input.sceneNotes;
        const patch = planned++ === 0 ? { placements: [] }
          : { placements: [{ id: 'counter--1', direction: 'right', distance: 1.5 }] };
        return send({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    type: 'function',
                    function: { name: 'place_objects', arguments: JSON.stringify(patch) },
                  },
                ],
              },
            },
          ],
        });
      }
      const payload = JSON.parse(body.messages.at(-1).content);
      const answer = payload.candidates
        ? { decision: 'reuse', id: payload.candidates[0]?.id, reason: '版本匹配' }
        : {
            assets: [asset, { ...table, requirements: { colors: ['蓝色'] } }],
            summary: '柜台和餐桌',
            sceneNotes: [],
            rules: [],
            acceptance: [],
          };
      return send({ choices: [{ message: { content: JSON.stringify(answer) } }] });
    }
    const result = (value) => send({ jsonrpc: '2.0', id: body.id, result: value });
    if (body.method === 'initialize') return result({
      protocolVersion: '2025-03-26',
      serverInfo: { name: engine === 'unity' ? 'unity-studio-bridge' : 'studio-scene-bridge' },
    });
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    const tools = ['art_read_scene', 'art_edit_scene', 'art_capture_camera'];
    if (body.method === 'tools/list') return result({ tools: tools.map((name) => ({ name })) });
    const { name, arguments: args } = body.params;
    observed.push(name);
    const state = () => ({
      projectId: args.projectId,
      engineVersion: String(revision),
      scenePath: engine === 'unity' ? 'Assets/kitchen.unity' : 'assets/kitchen.scene',
      scene,
      lastRequestId,
    });
    if (name === 'art_edit_scene') {
      if (args.initialize) {
        layoutInEngine.resolve();
        await releaseLayout.promise;
      }
      assert.equal(args.expectedEngineVersion, String(revision));
      if (args.initialize) scene = structuredClone(args.initialize);
      for (const change of args.patch.changes || [])
        Object.assign(
          scene.objects.find((o) => o.id === change.id),
          change,
        );
      for (const appearance of args.appearances) {
        assert.ok(args.models[appearance.modelUrl]);
        Object.assign(
          scene.objects.find((o) => o.id === appearance.id),
          appearance,
        );
        imported++;
      }
      revision++;
      lastRequestId = args.requestId;
    }
    const value = name === 'art_capture_camera' ? { ...state(), image } : state();
    return result({ structuredContent: value });
  });
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const remote = 'http://127.0.0.1:' + gateway.address().port;
  const app = createStudio({
    directory: dir,
    env: {
      STUDIO_MODEL_URL: remote,
      STUDIO_MODEL_KEY: 'test',
      STUDIO_MODEL: 'planner',
      STUDIO_SCENE_MODEL: 'scene-test',
      ...(engine === 'unity' ? { STUDIO_UNITY_MCP_URL: remote + '/mcp' } : { STUDIO_ENGINE_MCP_URL: remote + '/mcp' }),
      STUDIO_ART_URL: remote + '/media',
      STUDIO_ART_KEY: 'test',
      STUDIO_EMBEDDING_MODEL: 'embed-test',
    },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + app.server.address().port;
  t.after(async () => {
    releaseLayout.resolve();
    await app.close();
    await new Promise((r) => gateway.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  const api = async (path, body, status = 200) => {
    const response = await fetch(url + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const status = await api('/api/status');
  assert.equal(status.orchestrator, 'backend');
  assert.deepEqual(
    status.agents.map((a) => a.role),
    ['planning', 'art', 'scene'],
  );
  await api(
    '/api/library',
    {
      ...asset,
      styleVersion: 'kitchen-v1',
      file: { dataUrl: 'data:model/gltf-binary;base64,' + makeModel(asset).toString('base64') },
    },
    201,
  );
  const tableCard = await api(
    '/api/library',
    {
      ...table,
      styleVersion: 'kitchen-v1',
      file: { dataUrl: 'data:model/gltf-binary;base64,' + makeModel(table).toString('base64') },
    },
    201,
  );
  const project = await api(
    '/api/projects',
    {
      title: '厨房',
      engine,
      brief: '两张柜台，一张蓝色餐桌',
      mode: 'connected',
      styleVersion: 'kitchen-v1',
      reference: image,
    },
    201,
  );
  const path = '/api/projects/' + project.id;
  const until = async (predicate, description) => {
    let last;
    for (let i = 0; i < 400; i++) {
      last = await api(path);
      if (predicate(last)) return last;
      await delay(15);
    }
    assert.fail(description + ': ' + JSON.stringify({ tasks:last.tasks, progress:last.sceneProgress, feedback:last.sceneFeedback }));
  };
  await api(path + '/scene-feedback', { feedback: '镜头保留餐桌前方空间', requestId: 'initial-note' });
  await api(path + '/start', {});
  await until(p => p.sceneProgress?.stage === 'applying-layout', '工作台应报告正在写入占位场景');
  await layoutInEngine.promise;
  let p = await api(path + '/scene-control', { action: 'pause', requestId: 'stop-1' });
  assert.equal(p.sceneControl.state, 'pausing');
  assert.ok(initialNotes.includes('镜头保留餐桌前方空间'));
  const feedback = { feedback: '把第一张柜台再往右摆', requestId: 'move-1', editableIds: ['counter--1'] };
  await api(path + '/scene-feedback', feedback);
  p = await api(path + '/scene-feedback', feedback);
  assert.equal(p.sceneFeedback.filter(x => x.id === 'move-1').length, 1);
  await api(path + '/scene-control', { action: 'resume' }, 409);
  releaseLayout.resolve();
  p = await until(p => p.sceneControl.state === 'paused' && p.scene, '当前批次结束后应可接手');
  assert.equal(p.grayboxWitness.source, 'engine');
  const firstPreview = p.grayboxWitness;
  const initialX = scene.objects[0].x;
  assert.equal(scene.objects.filter(o => o.modelUrl).length, 0);
  assert.equal(p.sceneFeedback.find(x => x.id === 'move-1').status, 'queued');
  // An artist moves a different slot in the editor while the agent is paused.
  const manualZ = scene.objects[1].z - 1;
  scene.objects[1].z = manualZ;
  revision++;
  await api(path + '/scene-control', { action: 'resume', version: p.scene.version, requestId: 'resume-1' });
  let sawPartial = false;
  for (let n = 0; n < 400 && p.status !== 'review'; n++) {
    await delay(15);
    p = await api(path);
    assert.ok(!p.tasks.some((t) => t.status === 'failed'), JSON.stringify(p.tasks));
    if (
      !sawPartial &&
      p.spec.assets.find((a) => a.id === 'table')?.match?.status === 'review' &&
      p.tasks.find((t) => t.key === 'place:counter')?.status === 'done'
    ) {
      assert.equal(imported, 2);
      assert.ok(scene.objects.filter((o) => o.assetKey === 'counter').every((o) => o.modelUrl));
      assert.equal(scene.objects.find((o) => o.assetKey === 'table').modelUrl, null);
      sawPartial = true;
      await api(path + '/matches', { assetKey: 'table', assetId: tableCard.id, version: tableCard.version });
    }
  }
  assert.ok(sawPartial, '已确认的柜台须在餐桌等待时绑定到实际引擎');
  assert.equal(p.status, 'review');
  assert.equal(imported, 3);
  assert.equal(planned, 2);
  assert.equal(p.sceneFeedback.find(x => x.id === 'move-1').status, 'applied');
  assert.ok(scene.objects[0].x > initialX);
  const afterFirstMove = scene.objects[0].x;
  assert.equal(scene.objects[1].z, manualZ);
  assert.deepEqual(p.grayboxWitness, firstPreview);
  assert.equal(p.witness.source, 'engine');
  assert.ok(observed.includes('art_capture_camera'));
  const first = p.scene.version;
  p = await api(path + '/approve', { version: first, witnessUrl: p.witness.url });
  assert.equal(p.status, 'complete');
  const locked = scene.objects[1];
  locked.z -= 2;
  revision++;
  p = await api(path + '/scene-agent', {
    mode: 'feedback',
    version: first,
    feedback: '只将第一个柜台向右移',
    editableIds: ['counter--1'],
    lockedIds: ['counter--2'],
  });
  assert.equal(p.status, 'review');
  assert.ok(p.scene.objects[0].x > afterFirstMove);
  assert.equal(p.scene.objects[1].z, locked.z);
  const second = p.scene.version;
  await api(path + '/approve', { version: second, image }, 409);
  scene.objects[0].x = 8;
  revision++;
  await api(path + '/approve', { version: second, witnessUrl: p.witness.url }, 409);
  p = await api(path + '/scene-agent', { mode: 'adopt', version: second });
  assert.equal(p.status, 'complete');
  assert.equal(p.scene.objects[0].x, 8);
  assert.equal(planned, 3);
  const history = (await api(path + '/approvals')).approvals;
  assert.deepEqual(
    history.map((v) => v.sceneVersion),
    [p.scene.version, first],
  );
  assert.notEqual(history[0].engineVersion, history[1].engineVersion);
  assert.notEqual(history[0].sceneUrl, history[1].sceneUrl);
});
