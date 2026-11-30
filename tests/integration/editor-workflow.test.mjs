import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { makeModel, makeReference } from '../../capabilities/tools/model-production/tools.mjs';
import { createStudio } from '../../apps/api/server.mjs';

test('公司模式 HTTP 全程：搭占位、挂正式模型、按反馈改、拦截旧镜头、手调一次采用', async (t) => {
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
        const patch = planned++ === 0 ? { changes: [] } : { changes: [{ id: 'counter--1', x: 7 }] };
        return send({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    type: 'function',
                    function: { name: 'art_edit_scene', arguments: JSON.stringify(patch) },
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
    if (body.method === 'initialize') return result({ protocolVersion: '2025-03-26' });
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
      scenePath: 'kitchen.scene',
      scene,
      lastRequestId,
    });
    if (name === 'art_edit_scene') {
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
      STUDIO_ENGINE_MCP_URL: remote + '/mcp',
      STUDIO_ART_URL: remote + '/media',
      STUDIO_ART_KEY: 'test',
      STUDIO_EMBEDDING_MODEL: 'embed-test',
    },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + app.server.address().port;
  t.after(async () => {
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
      brief: '两张柜台，一张蓝色餐桌',
      mode: 'connected',
      styleVersion: 'kitchen-v1',
      reference: image,
    },
    201,
  );
  const path = '/api/projects/' + project.id;
  let p = await api(path + '/start', {});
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
  assert.equal(planned, 1);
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
  assert.equal(p.scene.objects[0].x, 7);
  assert.equal(p.scene.objects[1].z, locked.z);
  const second = p.scene.version;
  await api(path + '/approve', { version: second, image }, 409);
  scene.objects[0].x = 8;
  revision++;
  await api(path + '/approve', { version: second, witnessUrl: p.witness.url }, 409);
  p = await api(path + '/scene-agent', { mode: 'adopt', version: second });
  assert.equal(p.status, 'complete');
  assert.equal(p.scene.objects[0].x, 8);
  assert.equal(planned, 2);
  const history = (await api(path + '/approvals')).approvals;
  assert.deepEqual(
    history.map((v) => v.sceneVersion),
    [p.scene.version, first],
  );
  assert.notEqual(history[0].engineVersion, history[1].engineVersion);
  assert.notEqual(history[0].sceneUrl, history[1].sceneUrl);
});
