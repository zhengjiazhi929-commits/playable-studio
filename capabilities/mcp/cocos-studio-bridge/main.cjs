'use strict';
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

const name = 'studio-scene-bridge';
const version = '1.1.0';
const limit = 144 * 1024 * 1024;
const tools = ['art_read_scene', 'art_edit_scene', 'art_capture_camera', 'art_apply_scene'];
let busy = false;
const message = (scope, method, ...args) => Editor.Message.request(scope, method, ...args);
const scene = (method, ...args) => message('scene', 'execute-scene-script', { name, method, args });
function conflict(message) {
  throw Object.assign(Error(message), { code: 'VERSION_CONFLICT' });
}

async function read(projectId) {
  const state = await scene('read', projectId);
  // The saved scene's asset-db path identifies the target across editor sessions.
  const address = await message('asset-db', 'query-url', state.sceneUuid);
  if (!address?.startsWith('db://assets/')) throw Error('请先在本项目中保存并打开一个 Cocos 场景。');
  const scenePath = address.slice(5);
  const disk = await fs.readFile(path.resolve(Editor.Project.path, scenePath));
  const engineVersion = createHash('sha256').update(state.engineVersion).update(disk).digest('hex');
  return {
    ...state,
    projectId,
    scenePath,
    liveVersion: state.engineVersion,
    engineVersion,
    saved: !(await message('scene', 'query-dirty')),
  };
}

async function prepareModels(models, required) {
  const prepared = {};
  const dir = path.join(Editor.Project.path, 'assets', 'studio-bridge-models');
  const refs = [...new Set(required.filter(Boolean))];
  if (Object.keys(models || {}).some((url) => !refs.includes(url))) throw Error('包含未引用的模型文件。');
  if (refs.length) await fs.mkdir(dir, { recursive: true });
  for (const url of refs) {
    if (!/^\/files\/[a-f0-9]{64}$/.test(url)) throw Error('模型引用无效。');
    const hash = url.slice(7),
      assetUrl = 'db://assets/studio-bridge-models/' + hash + '.glb';
    const bytes = Buffer.from(models?.[url] || '', 'base64');
    if (
      bytes.length < 20 ||
      bytes.length > 32 * 1024 * 1024 ||
      bytes.toString('ascii', 0, 4) !== 'glTF' ||
      createHash('sha256').update(bytes).digest('hex') !== hash
    )
      throw Error('GLB 文件内容与引用不匹配。');
    const sceneIndex = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)).toString()).scene ?? 0;
    const dest = path.join(dir, hash + '.glb');
    try {
      await fs.writeFile(dest, bytes, { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (
        createHash('sha256')
          .update(await fs.readFile(dest))
          .digest('hex') !== hash
      )
        throw Error('已导入的资产文件发生变动。');
    }
    await message('asset-db', 'refresh-asset', 'db://assets/studio-bridge-models');
    // Import may outlive refresh-asset. Wait for the imported scene subasset.
    let prefab;
    for (let i = 0; i < 60; i++) {
      const id = await message('asset-db', 'query-uuid', assetUrl);
      const meta = id && (await message('asset-db', 'query-asset-meta', id));
      prefab = Object.values(meta?.subMetas || {}).find(
        (m) => m.importer === 'gltf-scene' && m.userData?.gltfIndex === sceneIndex,
      )?.uuid;
      if (prefab) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!prefab) throw Error('Cocos 未成功导入模型预制体。');
    prepared[url] = prefab;
  }
  return prepared;
}

async function invoke(tool, args) {
  if (!tools.includes(tool) || !/^[\w-]{1,96}$/.test(args.projectId || ''))
    throw Error('地编工具或项目 ID 无效。');
  if (busy) conflict('引擎正在处理其他任务。');
  busy = true;
  try {
    let state = await read(args.projectId);
    if (tool === 'art_read_scene') return state;
    if (args.scenePath && args.scenePath !== state.scenePath) conflict('当前不是请求的编辑器场景。');
    if (tool === 'art_edit_scene' && state.lastRequestId === args.requestId && args.requestId) {
      if (!state.saved) throw Error('上次写入未保存，请在 Cocos 保存后重试。');
      return state;
    }
    if (
      !(tool === 'art_apply_scene' && !state.scene && args.expectedEngineVersion === null) &&
      args.expectedEngineVersion !== state.engineVersion
    )
      conflict('引擎已被他人修改。');
    if (tool === 'art_capture_camera') {
      if (!state.saved) throw Error('请先保存现场再采集镜头。');
      const image = await scene('capture', args.projectId, state.liveVersion, state.sceneUuid);
      const after = await read(args.projectId);
      if (after.engineVersion !== state.engineVersion) conflict('截图期间现场已变更。');
      return {
        projectId: args.projectId,
        scenePath: state.scenePath,
        engineVersion: state.engineVersion,
        image,
      };
    }
    let { initialize, patch, appearances, requestId } = args;
    if (tool === 'art_apply_scene') {
      if (state.scene) throw Error('已有地编现场，请使用局部编辑工具保护人工调整。');
      initialize = args.scene;
      patch = { changes: [] };
      appearances = [];
      requestId = 'sync-' + String(args.sceneVersion);
    }
    if (
      !requestId ||
      typeof requestId !== 'string' ||
      requestId.length > 128 ||
      Boolean(initialize) === Boolean(state.scene)
    )
      throw Error('创建/编辑状态或请求 ID 无效。');
    if (
      !Array.isArray(appearances) ||
      !Array.isArray(patch?.changes ?? []) ||
      !Array.isArray((initialize || state.scene).objects) ||
      (initialize || state.scene).objects.length > 96
    )
      throw Error('无效的场景修改。');
    const required = (initialize?.objects || []).concat(appearances).map((o) => o.modelUrl);
    const prefabs = await prepareModels(args.models, required);
    if ((await read(args.projectId)).engineVersion !== state.engineVersion)
      conflict('模型导入期间现场已变更。');
    await scene(
      'edit',
      args.projectId,
      state.sceneUuid,
      state.liveVersion,
      { initialize, patch, appearances, requestId },
      prefabs,
    );
    await message('scene', 'snapshot');
    await message('scene', 'save-scene');
    if (await message('scene', 'query-dirty')) throw Error('Cocos 场景尚未保存。');
    state = await read(args.projectId);
    if (state.lastRequestId !== requestId) conflict('保存后场景与本次操作不符。');
    return { ...state, sceneVersion: args.sceneVersion };
  } finally {
    busy = false;
  }
}

async function serve(req, res) {
  const send = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const host = req.headers.host || '';
  if (!/^127\.0\.0\.1:\d+$/.test(host) || (req.headers.origin && req.headers.origin !== 'http://' + host))
    return send(403, { error: 'local client required' });
  const key = process.env.STUDIO_COCOS_MCP_KEY || process.env.STUDIO_ENGINE_MCP_KEY;
  if (key && req.headers.authorization !== 'Bearer ' + key)
    return send(401, { error: 'authentication required' });
  if (
    req.url !== '/mcp' ||
    req.method !== 'POST' ||
    !req.headers['content-type']?.startsWith('application/json')
  )
    return send(404, { error: 'unknown endpoint' });
  let id;
  try {
    const parts = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > limit) return send(413, { error: 'input too large' });
      parts.push(part);
    }
    const msg = JSON.parse(Buffer.concat(parts).toString());
    id = msg.id;
    if (msg.jsonrpc !== '2.0') throw Error('invalid RPC');
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (msg.method === 'initialize')
      result = {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name, version },
      };
    else if (msg.method === 'tools/list')
      result = {
        tools: tools.map((name) => ({
          name,
          inputSchema: {
            type: 'object',
            properties: { projectId: { type: 'string' } },
            required: ['projectId'],
          },
        })),
      };
    else if (msg.method === 'tools/call') {
      try {
        const payload = await invoke(msg.params.name, msg.params.arguments);
        result = { content: [], structuredContent: payload };
      } catch (error) {
        result = {
          isError: true,
          content: [{ type: 'text', text: error.message }],
          structuredContent: { code: error.code || 'ENGINE_ERROR' },
        };
      }
    } else return send(200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'unknown method' } });
    send(200, { jsonrpc: '2.0', id, result });
  } catch (error) {
    send(400, { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: error.message } });
  }
}
// The editor reloads extension modules in the same process. Remember a manual
// stop for this project until the user chooses Start or reopens the editor.
const pausedProjects = process[Symbol.for('playable-studio.cocos.paused-projects')] ??= new Set();
let server, ready, stopping, requested = false;

function startServer() {
  requested = true;
  if (stopping) return stopping.then(() => requested && startServer());
  if (server) return ready;
  const port = Number(process.env.STUDIO_ENGINE_BRIDGE_PORT || 4396);
  const instance = http.createServer(serve);
  server = instance;
  ready = new Promise(resolve => {
    function failed(error) {
      if (server === instance) server = null;
      if (error.code === 'EADDRINUSE') {
        console.warn('地编桥端口 ' + port + ' 已被占用。请先关闭占用该端口的桥，再从本工程的扩展菜单启动。');
      } else {
        console.warn('地编桥启动失败：' + error.message);
      }
      resolve(false);
    }
    instance.once('error', failed);
    try {
      instance.listen(port, '127.0.0.1', () => {
        if (requested) console.log('美术地编 MCP http://127.0.0.1:' + instance.address().port + '/mcp');
        resolve(true);
      });
    } catch (error) {
      failed(error);
    }
  });
  return ready;
}

function stopServer() {
  requested = false;
  if (stopping || !server) return stopping;
  const instance = server;
  stopping = ready.then(async listening => {
    if (listening) {
      await new Promise(resolve => {
        instance.close(resolve);
        instance.closeIdleConnections?.();
      });
    }
    if (server === instance) server = null;
    stopping = undefined;
  });
  return stopping;
}

exports.methods = {
  start() {
    pausedProjects.delete(Editor.Project.path);
    return startServer();
  },
  stop() {
    pausedProjects.add(Editor.Project.path);
    return stopServer();
  },
};
exports.load = () => {
  if (pausedProjects.has(Editor.Project.path) || process.argv?.some(arg => /^--build(?:=|$)/.test(arg))) return;
  return startServer();
};
exports.unload = stopServer;
