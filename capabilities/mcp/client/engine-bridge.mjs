import { engineScene, visualBinding } from './scene-projection.mjs';
import { createHash } from 'node:crypto';
import { problem } from '../../../core/errors.mjs';
import { snapshot, verifyApplied } from './scene-state.mjs';
import { engineEnvironment } from './project-engine.mjs';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SSE_EVENTS = 512;
const APPLY_TOOL = 'art_apply_scene';
const READ_TOOL = 'art_read_scene';
const EDIT_TOOL = 'art_edit_scene';
const UNREACHABLE = '引擎 MCP 连接中断或请求超时。';

function responseFor(text, id) {
  let json;
  try { json = JSON.parse(text); }
  catch { throw problem(502, '引擎返回了无效的 JSON-RPC 消息。'); }
  return (Array.isArray(json) ? json : [json]).find(message =>
    message?.jsonrpc === '2.0' && message.id === id &&
    !Object.hasOwn(message, 'method') && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')));
}

async function readReply(res, id) {
  const mime = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const sse = mime === 'text/event-stream';
  if ((!sse && mime !== 'application/json') || !res.body) {
    await res.body?.cancel();
    throw problem(502, '引擎未返回 JSON 或 SSE 工具结果。');
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = '', bytes = 0, events = 0, endsWithCR = false, scanFrom = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      bytes += value?.byteLength || 0;
      if (bytes > MAX_RESPONSE_BYTES) throw problem(502, '引擎 MCP 回执超过大小限制。');
      let chunk = decoder.decode(value, {stream: !done});
      if (sse && chunk) {
        if (endsWithCR && chunk.startsWith('\n')) chunk = chunk.slice(1);
        endsWithCR = chunk.endsWith('\r');
        chunk = chunk.replace(/\r\n?/g, '\n');
      }
      pending += chunk;
      if (sse) {
        let end;
        while ((end = pending.indexOf('\n\n', scanFrom)) >= 0) {
          const frame = pending.slice(0, end);
          pending = pending.slice(end + 2);
          scanFrom = 0;
          if (++events > MAX_SSE_EVENTS) throw problem(502, '引擎单次工具请求返回的事件过多。');
          const data = frame.split('\n').filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).replace(/^ /, '')).join('\n');
          if (!data.trim()) continue;
          const message = responseFor(data, id);
          if (message) return message;
        }
        scanFrom = Math.max(0, pending.length - 1);
      }
      if (done) {
        const message = !sse && responseFor(pending, id);
        if (message) return message;
        throw problem(502, '引擎未返回匹配当前请求的回执。');
      }
    }
  } finally {
    // A valid reply may be followed by an indefinitely open SSE stream.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function connectEngine(environment, requiredTools, optionalTools = [], signal) {
  const address = environment.STUDIO_ENGINE_MCP_URL;
  if (!address) throw problem(409, '尚未连接引擎 MCP。');
  const dest = new URL(address);
  if (dest.protocol !== 'https:' && !(dest.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(dest.hostname))) {
    throw problem(400, '引擎地址需要 HTTPS 或本机 HTTP。');
  }

  let session, protocol = '2025-03-26', serial = 1;
  async function rpc(method, params, notify = false) {
    const id = serial++;
    const headers = {'content-type':'application/json', accept:'application/json, text/event-stream', 'mcp-protocol-version':protocol};
    if (session) headers['mcp-session-id'] = session;
    if (environment.STUDIO_ENGINE_MCP_KEY) headers.authorization = 'Bearer ' + environment.STUDIO_ENGINE_MCP_KEY;
    try {
      const res = await fetch(dest, {
        method: 'POST', headers, body: JSON.stringify({jsonrpc:'2.0', ...(notify ? {} : {id}), method, params}),
        signal: signal || AbortSignal.timeout(45000), redirect: 'error'
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw problem(502, '引擎 MCP 请求失败（HTTP ' + res.status + '）。');
      }
      if (method === 'initialize') session = res.headers.get('mcp-session-id');
      if (notify) { await res.body?.cancel(); return; }
      const message = await readReply(res, id);
      if (Object.hasOwn(message, 'error') || !message.result || typeof message.result !== 'object') {
        throw problem(502, '引擎未返回有效的工具结果。');
      }
      return message.result;
    } catch (error) {
      if (error.status) throw error;
      if (method === 'initialize' && environment.STUDIO_REQUIRE_BUNDLED_BRIDGE) {
        const editor = environment.STUDIO_EXPECTED_ENGINE === 'unity' ? 'Unity' : 'Cocos Creator';
        throw problem(409, '尚未连接 ' + editor + '。请打开带桥接插件的目标工程，等编辑器加载完成后重试。', 'EDITOR_OFFLINE');
      }
      throw problem(502, UNREACHABLE);
    }
  }

  const init = await rpc('initialize', {protocolVersion:protocol, capabilities:{}, clientInfo:{name:'game-production',version:'0.1'}});
  if (typeof init.protocolVersion !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(init.protocolVersion)) {
    throw problem(502, '引擎 MCP 未返回有效的协议版本。');
  }
  const bridgeName = init.serverInfo?.name;
  const reportedEngine = bridgeName === 'studio-scene-bridge' ? 'cocos'
    : bridgeName === 'unity-studio-bridge' ? 'unity' : null;
  if (!reportedEngine && environment.STUDIO_REQUIRE_BUNDLED_BRIDGE)
    throw problem(409, '默认端口未找到工作台配套的编辑器桥。');
  if (reportedEngine && environment.STUDIO_EXPECTED_ENGINE && reportedEngine !== environment.STUDIO_EXPECTED_ENGINE)
    throw problem(409, '当前连接的编辑器与项目选择的引擎不同，请检查桥接地址。');
  protocol = init.protocolVersion;
  await rpc('notifications/initialized', {}, true);
  const listed = await rpc('tools/list', {});
  const names = new Set((Array.isArray(listed.tools) ? listed.tools : []).map(tool => tool.name));
  for (const name of requiredTools) {
    if (!names.has(name)) throw problem(409, '当前引擎桥未提供 ' + name + ' 工具。');
  }
  const allowed = new Set([...requiredTools, ...optionalTools.filter(name => names.has(name))]);
  const call = async (name, args) => {
    if (!allowed.has(name)) throw problem(403, '该工具未获授权。');
    const result = await rpc('tools/call', { name, arguments: args });
    if (result.isError) {
      const conflict = result.structuredContent?.code === 'VERSION_CONFLICT';
      throw problem(conflict ? 409 : 502, conflict ? '编辑器已发生变化，请重新读取。' : '引擎执行失败：' + String(result.content?.find(c => c.type === 'text')?.text || name).slice(0,400));
    }
    if (result.structuredContent) return result.structuredContent;
    try { return JSON.parse(result.content?.find(c => c.type === 'text')?.text || '{}'); }
    catch { throw problem(502, '引擎保存回执格式无效。'); }
  };
  call.supports = name => allowed.has(name);
  return call;
}

export async function probeEditors(env) {
  const entries = await Promise.all(['cocos', 'unity'].map(async engine => {
    const environment = engineEnvironment(env, { engine });
    let connected = false;
    let detail;
    try {
      const peer = await connectEngine(environment, [], [READ_TOOL, EDIT_TOOL, APPLY_TOOL], AbortSignal.timeout(1200));
      connected = peer.supports(APPLY_TOOL) || (peer.supports(READ_TOOL) && peer.supports(EDIT_TOOL));
      if (!connected) detail = '该 MCP 服务缺少场景工具。';
    } catch (error) {
      // An idle default port is normal. For protocol and authentication
      // failures return our own diagnostic, never the URL or response body.
      if (error instanceof TypeError) detail = '编辑器桥地址无效。';
      else if (error.code !== 'EDITOR_OFFLINE')
        detail = error.status ? error.message : UNREACHABLE;
    }
    return [engine, { configured: true, explicit: !environment.STUDIO_REQUIRE_BUNDLED_BRIDGE, connected, ...(detail && { detail }) }];
  }));
  return Object.fromEntries(entries);
}

function modelFiles(objects, repo) {
  const models = Object.create(null);
  for (const object of objects) {
    if (object.modelUrl && !Object.hasOwn(models, object.modelUrl)) {
      models[object.modelUrl] = repo.file(object.modelUrl).bytes.toString('base64');
    }
  }
  return models;
}

// Send only differences. The previous receipt must still match the open editor;
// the editor owns other slot details such as anchor transforms.
export function localChanges(current, desired) {
  const byId = new Map(current.objects.map(o => [o.id, o]));
  const changes = [], appearances = [];
  for (const item of desired.objects) {
    const existing = byId.get(item.id);
    const move = { id: item.id };
    for (const axis of ['x', 'z']) {
      if (Math.fround(item[axis]) !== Math.fround(existing[axis])) move[axis] = item[axis];
    }
    const y = item.engineTransform?.y ?? 0;
    if (Math.fround(y) !== Math.fround(existing.engineTransform?.y ?? 0)) move.y = y;
    const angle = (item.rotation - existing.rotation) % 360;
    if (Math.min(Math.abs(angle), 360 - Math.abs(angle)) > 0.00001) move.rotation = item.rotation;
    if (Object.keys(move).length > 1) changes.push(move);
    const binding = visualBinding(item);
    const previous = visualBinding(existing);
    const sameMount = ['position','scale'].every((key) => {
      const a = binding.modelMount?.[key], b = previous.modelMount?.[key];
      return a && b ? a.every((n,i) => Math.abs(n-b[i]) < 1e-5) : a === b;
    });
    if (item.modelUrl !== existing.modelUrl || item.assetVersion !== existing.assetVersion || !sameMount ||
        item.initialVisible !== existing.initialVisible) appearances.push(binding);
  }
  const patch = { changes };
  for (const key of ['camera', 'light']) {
    const actual = current[key], wanted = desired[key];
    const changed = Object.keys(wanted).some(field => {
      const values = [wanted[field]].flat(), observed = [actual[field]].flat();
      return values.length !== observed.length || values.some((n, i) => Math.abs(n - observed[i]) > 0.0001);
    });
    if (changed) patch[key] = wanted;
  }
  return { patch, appearances };
}

async function syncEditableScene(call, project, repo, report) {
  const scene = engineScene(project.scene), previous = project.engineReceipt;
  const read = async () => snapshot(await call(READ_TOOL, { projectId: project.id }), project);
  let live = await read();
  if (live.saved === false) throw problem(409, '编辑器中有未保存的修改，请先保存当前场景。');
  if (previous && live.scenePath !== previous.scenePath)
    throw problem(409, '请在编辑器中打开上次同步的场景。');
  const requestId = createHash('sha256')
    .update(JSON.stringify(['local-sync', project.id, previous?.engineVersion ?? null, scene]))
    .digest('hex');
  // A lost HTTP reply can leave the exact edit already saved. Verify it before acknowledging it.
  if (live.lastRequestId !== requestId) {
    if (previous && (!live.scene || live.engineVersion !== previous.engineVersion))
      throw problem(409, '引擎场景与上次同步时的版本不一致，已保留编辑器中的内容。');
    if (!previous && live.scene) throw problem(409, '当前引擎场景已有项目节点，缺少对应的同步记录。');
    if (previous?.sceneVersion === scene.version) {
      verifyApplied(live.scene, scene);
      return previous;
    }
    const { patch, appearances } = live.scene ? localChanges(live.scene, scene) : { patch: { changes: [] }, appearances: [] };
    if (!live.scene || patch.changes.length || patch.camera || patch.light || appearances.length) {
      report('applying-sync', '正在把工作台场景同步到编辑器。', { scenePath: live.scenePath });
      const reply = await call(EDIT_TOOL, {
        projectId: project.id, scenePath: live.scenePath, expectedEngineVersion: live.engineVersion,
        sceneVersion: scene.version, requestId, initialize: live.scene ? null : scene,
        patch, appearances, models: modelFiles(live.scene ? appearances : scene.objects, repo),
      });
      report('verifying', '正在读回编辑器保存的版本。', { scenePath: live.scenePath });
      const saved = await read();
      if (saved.scenePath !== live.scenePath || saved.engineVersion !== reply.engineVersion ||
          reply.projectId !== project.id || reply.scenePath !== live.scenePath || saved.lastRequestId !== requestId)
        throw problem(409, '写入后引擎场景已变化，请检查当前场景。');
      live = saved;
    }
  }
  if (!live.scene || live.saved === false) throw problem(409, '引擎未保存本次场景。');
  verifyApplied(live.scene, scene);
  return { engineVersion: live.engineVersion, sceneVersion: scene.version, scenePath: live.scenePath };
}

export async function syncToEngine({environment, project, repo, report = () => {}}) {
  report('connecting', '正在连接项目的引擎桥。');
  const call = await connectEngine(engineEnvironment(environment, project), [APPLY_TOOL], [READ_TOOL, EDIT_TOOL]);
  report('connected', '已连接目标编辑器。');
  if (call.supports(READ_TOOL) && call.supports(EDIT_TOOL)) return syncEditableScene(call, project, repo, report);
  report('applying-sync', '正在把工作台场景同步到编辑器。');
  const witness = await call(APPLY_TOOL, {
    projectId: project.id, sceneVersion: project.scene.version, expectedEngineVersion: project.engineReceipt?.engineVersion ?? null,
    ...(project.engineReceipt && { scenePath: project.engineReceipt.scenePath }),
    scene: engineScene(project.scene), models: modelFiles(project.scene.objects, repo)
  });
  const version = witness?.engineVersion;
  if (witness?.projectId !== project.id || witness.sceneVersion !== project.scene.version ||
      !(Number.isSafeInteger(version) || (typeof version === 'string' && version.trim())) ||
      typeof witness.scenePath !== 'string' || !witness.scenePath.trim() ||
      (project.engineReceipt && witness.scenePath !== project.engineReceipt.scenePath)) {
    throw problem(502, '引擎未返回匹配本次场景版本的保存凭据。');
  }
  return {engineVersion: String(version), sceneVersion: witness.sceneVersion, scenePath: witness.scenePath};
}
