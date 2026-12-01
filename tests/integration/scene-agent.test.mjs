import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStudio } from '../../apps/api/server.mjs';
import { makeReference } from '../../capabilities/tools/model-production/tools.mjs';
import { planScene, patchScene, layoutConflicts } from '../../capabilities/tools/scene/tools.mjs';
import { connectEngine, syncToEngine } from '../../capabilities/mcp/client/engine-bridge.mjs';
import { runSceneAgent } from '../../agents/level-design/edit-scene.mjs';

const spec = {
  assets: [
    { id: 'a', kind: 'table', name: '桌' },
    { id: 'b', kind: 'chair', name: '椅' },
  ],
  sceneNotes: [],
};
const image = { dataUrl: 'data:image/png;base64,' + makeReference().bytes.toString('base64') };
async function peer(t) {
  const project = { id: 'kitchen', spec, scene: planScene(spec) };
  const fixture = {
    project,
    scene: structuredClone(project.scene),
    edits: 0,
    answers: [],
    batches: [],
    captures: 0,
    rev: 1,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const msg = JSON.parse(Buffer.concat(chunks));
    const send = (obj) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(obj));
    if (req.url === '/chat/completions') {
      fixture.batches.push(msg);
      return send({
        choices: [
          {
            message: {
              tool_calls: [
                {
                  type: 'function',
                  function: {
                    name: 'place_objects',
                    arguments: JSON.stringify(fixture.answers.shift()),
                  },
                },
              ],
            },
          },
        ],
      });
    }
    const result = (value) => send({ jsonrpc: '2.0', id: msg.id, result: value });
    if (msg.method === 'initialize') return result({ protocolVersion: '2025-03-26' });
    if (msg.method === 'notifications/initialized') return res.writeHead(202).end();
    if (msg.method === 'tools/list')
      return result({
        tools: ['art_read_scene', 'art_edit_scene', 'art_capture_camera'].map((name) => ({ name })),
      });
    const { name, arguments: args } = msg.params;
    if (name === 'art_edit_scene') {
      assert.equal(String(fixture.rev), args.expectedEngineVersion);
      for (const { y, ...fields } of args.patch.changes) {
        const slot = fixture.scene.objects.find((o) => o.id === fields.id);
        Object.assign(slot, fields);
        if (y !== undefined) {
          slot.engineTransform ??= { y: 0, euler: [0, slot.rotation, 0], scale: [1, 1, 1] };
          slot.engineTransform.y = y;
        }
      }
      if (args.patch.camera && !fixture.ignoreCamera)
        Object.assign(fixture.scene.camera, args.patch.camera);
      fixture.last = args.requestId;
      fixture.rev++;
      fixture.edits++;
    }
    if (name === 'art_capture_camera') fixture.captures++;
    const state = {
      projectId: 'kitchen',
      scene: fixture.scene,
      scenePath: 'assets/Kitchen.scene',
      engineVersion: String(fixture.rev),
      lastRequestId: fixture.last,
    };
    return result({
      structuredContent:
        name === 'art_capture_camera'
          ? { ...state, image, engineVersion: fixture.staleImage ? 'stale' : state.engineVersion }
          : state,
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const url = 'http://127.0.0.1:' + server.address().port;
  fixture.run = (args = {}) =>
    runSceneAgent({
      mode: 'feedback',
      project,
      editableIds: ['a--1'],
      lockedIds: ['b--1'],
      feedback: '右移桌子',
      environment: {
        STUDIO_SCENE_MODEL: 'scene-company',
        STUDIO_MODEL_URL: url,
        STUDIO_MODEL_KEY: 'test',
        STUDIO_ENGINE_MCP_URL: url,
      },
      repo: { get: () => project, change: (_, fn) => fn(project), saveFile: () => '/files/test' },
      ...args,
    });
  return fixture;
}

test('地编仅发送授权实例，小步修正一次后取回同版本镜头，重试不重复修改引擎', async (t) => {
  const f = await peer(t);
  f.answers.push({ placements: [{ id: 'b--1', direction:'right' }] }, { placements: [{ id: 'a--1', direction:'right', distance:7 }] });
  const r = await f.run();
  assert.equal(f.edits, 1);
  assert.equal(f.batches.length, 2);
  assert.equal(f.captures, 2);
  assert.deepEqual(
    f.batches[0].messages[1].content.map((v) => v.type),
    ['text', 'image_url'],
  );
  assert.equal(f.batches[0].model, 'scene-company');
  assert.equal(r.witness.engineVersion, r.receipt.engineVersion);
  assert.ok(r.scene.objects[0].x > f.project.scene.objects[0].x);
  assert.equal(r.scene.objects[1].x, f.project.scene.objects[1].x);
  const retried = await f.run();
  assert.deepEqual(retried, r);
  assert.equal(f.edits, 1);
  assert.equal(f.batches.length, 2);
});
test('已被锁定或意外重叠时阻止写入，明确标出的叠放允许', async (t) => {
  const f = await peer(t),
    other = f.scene.objects[1];
  const overlap = { changes: [{ id: 'a--1', x: other.x, z: other.z }] };
  f.answers.push(overlap, overlap);
  await assert.rejects(f.run(), { status: 422 });
  assert.equal(f.edits, 0);
  const stacked = structuredClone(f.scene);
  Object.assign(stacked.objects[0], { x: other.x, z: other.z });
  assert.equal(layoutConflicts(stacked, { overlapPairs: [['a', 'b']] }).length, 0);
});
test('只授权移动时拒绝 Agent 顺便改朝向，原始坐标请求也不能绕过后端', async t => {
  const f = await peer(t);
  f.answers.push({ placements:[{id:'a--1', faceTargetId:'b--1'}] },
    { changes:[{id:'a--1',rotation:45}] });
  await assert.rejects(f.run({ operations:{'a--1':['move']} }), { status:422 });
  assert.equal(f.edits,0);
});

test('锁定姿态和无关对象不会被自动返修回放，显式手调可以移动自己的锁定物件', async t => {
  const f = await peer(t);
  const target = f.project.scene.objects[0];
  const other = f.project.scene.objects[1];
  target.artistLocked = true;
  const { sceneEditScope } = await import('../../core/tool-policy.mjs');
  assert.throws(() => sceneEditScope(f.project.scene.objects, {mode:'feedback',editableIds:[target.id]}));
  const manual = sceneEditScope(f.project.scene.objects, {mode:'feedback',editableIds:[target.id],manual:true});
  assert.deepEqual(manual.ids,[target.id]);
  const oldX = f.scene.objects[0].x;
  target.x += 4;
  other.x = oldX + 5;
  f.project.engineReceipt = {scenePath:'assets/Kitchen.scene', engineVersion:'1'};
  const result = await f.run({ mode:'build',applySolvedScene:true, taskKey:'feedback:repair',
    lockedIds:[], editableIds:[target.id,other.id], operations:{[target.id]:['move'],[other.id]:['move']} });
  assert.equal(result.scene.objects[0].x,oldX);
  assert.equal(result.scene.objects[0].artistLocked,true);
  assert.equal(result.scene.objects[1].x,other.x);
  assert.equal(f.batches.length,0);
});

test('允许叠放时只抬高获准实例，保留另一实例的高度', async (t) => {
  const f = await peer(t);
  f.project.spec = { ...spec, overlapPairs: [['a', 'b']] };
  const other = f.scene.objects[1];
  other.engineTransform = { y: 0.5, euler: [0, other.rotation, 0], scale: [1, 1, 1] };
  f.answers.push({ placements: [{ id: 'a--1', supportId:other.id }] });
  const { scene } = await f.run();
  assert.equal(scene.objects[0].engineTransform.y, 1.5);
  assert.equal(scene.objects[1].engineTransform.y, 0.5);
});
test('异步本地版本冲突可阻止编辑；跨版截图或未执行的镜头修改不能进入验收', async (t) => {
  const f = await peer(t);
  f.answers.push({ placements: [{ id: 'a--1', direction:'right', distance:6 }] });
  await assert.rejects(f.run({ assertCurrent: async () => false }), { status: 409 });
  assert.equal(f.edits, 0);
  f.staleImage = true;
  await assert.rejects(f.run({ mode: 'adopt' }), { status: 409 });
  f.staleImage = false;
  f.ignoreCamera = true;
  f.answers.push({ placements: [], camera: { fov: 73 } });
  await assert.rejects(f.run({ allowCamera: true }), { status: 409 });
  await assert.rejects(f.run({ allowCamera: true }), { status: 409 });
  assert.equal(f.edits, 1);
});

// Execute the shipped scene script against minimal Cocos node/component doubles.
// This also tests the editor's actual request handlers without launching an editor.
async function loadNative() {
  class Vec3 {
    constructor(x = 0, y = 0, z = 0) {
      Object.assign(this, { x, y, z });
    }
  }
  class Color {
    constructor(r = 255, g = 255, b = 255) {
      Object.assign(this, { r, g, b });
    }
  }
  class Mesh {}
  class Material {}
  class Prefab {}
  class MeshRenderer {
    sharedMaterials = [];
    setSharedMaterial(m, i) {
      this.sharedMaterials[i] = m;
    }
  }
  class Camera {
    fov = 40;
    enabledInHierarchy = true;
    camera = { update() {} };
  }
  class DirectionalLight {
    color = new Color();
    illuminance = 42;
  }
  let serial = 0;
  class Node {
    constructor(name) {
      this.name = name;
      this.uuid = 'node-' + ++serial;
      this.children = [];
      this.components = [];
      this.active = true;
      this.layer = 1;
      this.position = new Vec3();
      this.eulerAngles = new Vec3();
      this.rotation = { x: 0, y: 0, z: 0, w: 1 };
      this.scale = new Vec3(1, 1, 1);
      this.forward = new Vec3(0, 0, -1);
    }
    get worldPosition() {
      return this.position;
    }
    get activeInHierarchy() {
      return this.active && (this.parent?.activeInHierarchy ?? true);
    }
    setPosition(x, y, z) {
      this.position = new Vec3(x, y, z);
    }
    setWorldPosition(p) {
      this.position = p;
    }
    setScale(x, y, z) {
      this.scale = new Vec3(x, y, z);
    }
    setRotationFromEuler(x, y, z) {
      this.eulerAngles = new Vec3(x, y, z);
      this.rotation = { x, y, z, w: 1 };
    }
    lookAt(p) {
      const v = ['x', 'y', 'z'].map((k) => p[k] - this.position[k]);
      const len = Math.hypot(...v);
      this.forward = new Vec3(...v.map((x) => x / len));
    }
    addChild(n) {
      n.parent = this;
      this.children.push(n);
    }
    removeFromParent() {
      this.parent.children = this.parent.children.filter((n) => n !== this);
      this.parent = null;
    }
    destroy() {}
    getChildByName(name) {
      return this.children.find((n) => n.name === name);
    }
    addComponent(Type) {
      const c = new Type();
      c.node = this;
      this.components.push(c);
      return c;
    }
    getComponent(Type) {
      return this.getComponents(Type)[0];
    }
    getComponents(Type) {
      return this.components.filter((c) => c instanceof Type);
    }
  }
  class RenderTexture {
    reset({ width, height }) {
      this.size = width * height * 4;
    }
    readPixels() {
      return new Uint8Array(this.size);
    }
    destroy() {}
  }
  const scene = new Node('Kitchen'),
    cc = {
      Node,
      Camera,
      DirectionalLight,
      Mesh,
      Material,
      Prefab,
      Vec3,
      Color,
      MeshRenderer,
      RenderTexture,
      js: { getClassName: (v) => v.constructor.name },
      director: { getScene: () => scene, root: { pipeline: { render() {} } } },
      assetManager: {
        loadAny({ uuid, type }, callback) {
          const res = new type();
          res.uuid = uuid;
          callback(null, res);
        },
      },
      instantiate(prefab) {
        const model = new Node('model');
        const r = model.addComponent(MeshRenderer);
        r.mesh = Object.assign(new Mesh(), { uuid: prefab.uuid + '-mesh' });
        return model;
      },
    };
  const localRequire = createRequire(import.meta.url),
    exports = {};
  vm.runInNewContext(
    await readFile(new URL('../../capabilities/mcp/cocos-studio-bridge/scene.cjs', import.meta.url), 'utf8'),
    {
      Buffer,
      exports,
      module: { paths: [] },
      require: (name) => (name === 'cc' ? cc : localRequire(name)),
      Editor: { App: { path: '/tmp' } },
    },
  );
  return { ops: exports.methods, scene };
}
test('原生 Cocos 处理器就地挂模型、保留手调高度和锚点，实际模型被替换后拒绝给出有效绑定', async () => {
  const { ops, scene } = await loadNative();
  const init = ops.read('p'),
    s = planScene(spec);
  s.objects[1].initialVisible = false;
  s.objects[1].activePhases = ['unlocked'];
  await ops.edit(
    'p',
    scene.uuid,
    init.engineVersion,
    { initialize: s, patch: { changes: [] }, appearances: [], requestId: 'one' },
    {},
  );
  const stage = scene.getChildByName('Game Production p'),
    slot = stage.getChildByName('桌');
  const hidden = stage.getChildByName('椅');
  assert.equal(hidden.active,false);
  assert.equal(ops.read('p').scene.objects[1].initialVisible,false);
  hidden.active = true;
  assert.equal(ops.read('p').scene.objects[1].initialVisible,true);
  hidden.active = false;
  slot.setPosition(2, 5, 3);
  slot.setScale(1, 1.5, 1);
  slot.getChildByName('Interaction').setPosition(1, 2, 3);
  const modelMount = {position:[0.1, -0.2, 0.3], scale:[0.65,0.65,0.65]};
  const moved = ops.read('p'),
    url = '/files/' + 'a'.repeat(64);
  await ops.edit(
    'p',
    scene.uuid,
    moved.engineVersion,
    {
      patch: { changes: [{ id: 'a--1', z: 7 }] },
      appearances: [{ id: 'a--1', modelUrl: url, assetVersion: 'a@1', modelMount }],
      requestId: 'two',
    },
    { [url]: 'prefab-a' },
  );
  const actual = ops.read('p'),
    asset = actual.scene.objects[0];
  assert.equal(asset.modelMount.scale.join(','), '0.65,0.65,0.65');
  assert.equal(asset.modelMount.position.join(','), '0.1,-0.2,0.3');
  assert.equal(asset.engineTransform.y, 5);
  assert.equal(asset.engineTransform.scale[1], 1.5);
  assert.equal(asset.anchors[0].position.join(','), '1,2,3');
  assert.equal(asset.z, 7);
  assert.equal(asset.modelUrl, url);
  assert.equal(actual.lastRequestId, 'two');
  assert.match(
    ops.capture('p', actual.engineVersion, scene.uuid).dataUrl,
    /^data:image\/png;base64,iVBOR/,
  );
  await assert.rejects(
    ops.edit(
      'p',
      scene.uuid,
      init.engineVersion,
      { patch: { changes: [] }, appearances: [], requestId: 'stale' },
      {},
    ),
    /已变化/,
  );
  await ops.edit(
    'p',
    scene.uuid,
    actual.engineVersion,
    { patch: { changes: [{ id: 'b--1', y: 2 }] }, appearances: [], requestId: 'three' },
    {},
  );
  const raised = ops.read('p').scene.objects;
  assert.equal(raised[0].engineTransform.y, 5);
  assert.equal(raised[1].engineTransform.y, 2);
  const model = slot.getChildByName('Studio Visual').getChildByName('Studio Calibration').getChildByName('Studio Model');
  model.components[0].mesh.uuid = 'different';
  assert.throws(() => ops.read('p'), /替换/);
  model.removeFromParent();
  assert.throws(() => ops.read('p'), /缺少/);
});

test('旧版 Cocos 项目沿用原节点、镜头与版本继续编辑', async () => {
  const { ops, scene } = await loadNative();
  const initial = ops.read('p');
  const create = { initialize: planScene(spec), patch: { changes: [] }, appearances: [], requestId: 'create' };
  await ops.edit('p', scene.uuid, initial.engineVersion, create, {});
  const stage = scene.getChildByName('Game Production p');
  stage.name = 'Art Studio p';
  const slot = stage.getChildByName('桌');
  const prior = ops.read('p');
  assert.equal(prior.lastRequestId, 'create');
  assert.match(ops.capture('p', prior.engineVersion, scene.uuid).dataUrl, /^data:image\/png;base64,/);
  assert.equal(ops.read('p').engineVersion, prior.engineVersion);
  await assert.rejects(ops.edit('p', scene.uuid, prior.engineVersion, create, {}), /建场状态已变化/);
  await ops.edit('p', scene.uuid, prior.engineVersion, {
    patch: { changes: [{ id: 'a--1', x: 3 }] }, appearances: [], requestId: 'update',
  }, {});
  assert.equal(scene.children.length, 1);
  assert.equal(scene.getChildByName('Art Studio p'), stage);
  assert.equal(stage.getChildByName('桌'), slot);
  assert.equal(slot.position.x, 3);
  assert.equal(ops.read('p').lastRequestId, 'update');
});

// Run both shipped bridge processes against the native scene doubles above.
// Only Cocos' message bus, asset database and project directory are substituted.
async function startBundledBridge(t, directory) {
  const native = await loadNative();
  const sceneFile = join(directory, 'assets', 'Kitchen.scene');
  await mkdir(join(directory, 'assets'));
  await writeFile(sceneFile, '{}');
  let saves = 0, interruptedSave = null;
  async function request(scope, method, arg) {
    switch (scope + '/' + method) {
      case 'scene/execute-scene-script':
        if (arg.method === 'read' && saves === interruptedSave) {
          interruptedSave = null;
          throw Error('模拟读回中断');
        }
        return native.ops[arg.method](...arg.args);
      case 'scene/query-dirty': return false;
      case 'scene/snapshot':
      case 'asset-db/refresh-asset': return;
      case 'scene/save-scene': return writeFile(sceneFile, String(++saves));
      case 'asset-db/query-url': return 'db://assets/Kitchen.scene';
      case 'asset-db/query-uuid': return arg;
      case 'asset-db/query-asset-meta':
        return { subMetas: { scene: { importer: 'gltf-scene', userData: { gltfIndex: 0 }, uuid: arg + '-prefab' } } };
      default: throw Error('Unexpected editor message: ' + scope + '/' + method);
    }
  }
  let server;
  const exports = {}, localRequire = createRequire(import.meta.url);
  vm.runInNewContext(
    await readFile(new URL('../../capabilities/mcp/cocos-studio-bridge/main.cjs', import.meta.url), 'utf8'),
    {
      exports, Buffer, setTimeout,
      process: { env: { STUDIO_ENGINE_BRIDGE_PORT: '0' } },
      require: name => name === 'node:http'
        ? { createServer: handler => (server = http.createServer(handler)) }
        : localRequire(name),
      Editor: { Project: { path: directory }, Message: { request } },
    },
  );
  exports.methods.start();
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    exports.methods.stop();
    server.closeAllConnections();
    await closed;
  });
  return {
    ...native, url: 'http://127.0.0.1:' + server.address().port + '/mcp',
    get saves() { return saves; },
    interruptNextSaveReceipt() { interruptedSave = saves + 1; },
  };
}

test('本地项目修改摆放后再次同步到自带 Cocos 桥，保留原节点并保护编辑器手调', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cocos-local-resync-'));
  let studio;
  t.after(async () => {
    await studio?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const bridge = await startBundledBridge(t, directory);
  studio = createStudio({ directory: join(directory, 'studio'), env: { STUDIO_ENGINE_MCP_URL: bridge.url } });
  studio.server.listen(0, '127.0.0.1');
  await once(studio.server, 'listening');
  const base = 'http://127.0.0.1:' + studio.server.address().port;
  async function request(path, method = 'GET', data, status = 200) {
    const response = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  }
  let p = await request('/api/projects', 'POST', { title: '摆放', brief: '放一个柜台。' }, 201);
  const path = '/api/projects/' + p.id;
  p = await request(path + '/start', 'POST', {});
  for (let i = 0; i < 500 && p.status !== 'review'; i++) {
    await delay(20);
    p = await request(path);
  }
  assert.equal(p.status, 'review');
  const sync = () => request(path + '/engine-sync', 'POST', { version: p.scene.version });
  const move = x => request(path + '/scene', 'PATCH', {
    version: p.scene.version, changes: [{ id: p.scene.objects[0].id, x }],
  });
  p = await sync();
  const first = p.engineReceipt;
  const object = p.scene.objects[0];
  const root = bridge.scene.getChildByName('Game Production ' + p.id);
  const slot = root.getChildByName(object.name);
  const mount = slot.getChildByName('Studio Visual');
  const model = mount.getChildByName('Studio Calibration').getChildByName('Studio Model');
  assert.ok(model);
  assert.equal(slot.position.x, object.x);
  p = await move(object.x + 2);
  assert.equal(slot.position.x, object.x);
  p = await sync();
  assert.equal(p.engineReceipt.sceneVersion, p.scene.version);
  assert.notEqual(p.engineReceipt.engineVersion, first.engineVersion);
  assert.equal(bridge.scene.getChildByName(root.name), root);
  assert.equal(root.getChildByName(object.name), slot);
  assert.equal(slot.getChildByName('Studio Visual').getChildByName('Studio Calibration').getChildByName('Studio Model'), model);
  assert.equal(bridge.ops.read(p.id).scene.objects[0].x, object.x + 2);

  const last = p.engineReceipt;
  const savedCount = bridge.saves;
  p = await sync();
  assert.equal(bridge.saves, savedCount);
  assert.deepEqual(p.engineReceipt, last);
  slot.setPosition(object.x + 3, slot.position.y, slot.position.z);
  p = await move(object.x + 4);
  await request(path + '/engine-sync', 'POST', { version: p.scene.version }, 409);
  assert.equal(slot.position.x, object.x + 3);
  assert.deepEqual((await request(path)).engineReceipt, last);
  p = await request(path + '/scene-control', 'POST', { action: 'pause' });
  assert.equal(p.sceneControl.state, 'paused');
  await request(path + '/engine-sync', 'POST', { version: p.scene.version }, 409);
  p = await request(path + '/scene-control', 'POST', { action: 'resume', version: p.scene.version });
  assert.equal(p.scene.objects[0].x, object.x + 3);
  assert.equal(p.engineManaged, false, '本地项目交回后继续使用显式同步');
  assert.equal(p.sceneControl.paused, false);
  // Apply a manual camera note through the local workflow, then explicitly sync it.
  for (let i = 0; i < 100 && p.status !== 'review'; i++) { await delay(10); p = await request(path); }
  p = await request(path + '/scene-feedback', 'POST', {
    version:p.scene.version, feedback:'把主体的构图调得更紧凑', allowCamera:true, requestId:'manual-fov',
  });
  const fov = p.scene.camera.fov - 4;
  p = await request(path + '/scene', 'PATCH', { version:p.scene.version, feedbackId:'manual-fov', camera:{ fov } });
  for (let i = 0; i < 100 && p.status !== 'review'; i++) { await delay(10); p = await request(path); }
  p = await sync();
  assert.equal(bridge.ops.read(p.id).scene.camera.fov, fov);
  assert.equal(slot.position.x, object.x + 3);
});

test('旧版首次同步的场景可继续修改，保存后读回中断可以重试且只写一次', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'cocos-upgrade-resync-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const bridge = await startBundledBridge(t, directory);
  const environment = { STUDIO_ENGINE_MCP_URL: bridge.url };
  const project = { id: 'existing-project', scene: planScene(spec) };

  // The released client initialized the scene with art_apply_scene and kept only this receipt.
  const oldClient = await connectEngine(environment, ['art_apply_scene']);
  const { engineVersion, sceneVersion, scenePath } = await oldClient('art_apply_scene', {
    projectId: project.id, sceneVersion: project.scene.version, expectedEngineVersion: null,
    scene: project.scene, models: {},
  });
  project.engineReceipt = { engineVersion, sceneVersion, scenePath };
  assert.equal(bridge.ops.read(project.id).lastRequestId, 'sync-' + sceneVersion);

  const first = project.scene.objects[0];
  project.scene = patchScene(project.scene, sceneVersion, [{ id: first.id, z: first.z + 2, rotation: 70 }]);
  bridge.interruptNextSaveReceipt();
  const sync = () => syncToEngine({ environment, project, repo: {} });
  await assert.rejects(sync, { status: 502, message: /模拟读回中断/ });
  assert.equal(bridge.saves, 2);
  const observed = bridge.ops.read(project.id).scene.objects[0];
  assert.equal(observed.z, first.z + 2);
  assert.equal(observed.rotation, 70);

  const recovered = await sync();
  assert.equal(bridge.saves, 2);
  assert.equal(recovered.sceneVersion, project.scene.version);
  assert.equal(recovered.scenePath, scenePath);
  assert.notEqual(recovered.engineVersion, engineVersion);
});
