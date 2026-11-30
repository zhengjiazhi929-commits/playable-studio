import { problem } from '../../../core/errors.mjs';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_SSE_EVENTS = 512;
const APPLY_TOOL = 'art_apply_scene';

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

// Called by the explicit sync route. An editor or adapter must already be running.
export async function connectEngine(environment, requiredTools) {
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
        signal: AbortSignal.timeout(45000), redirect: 'error'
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
      throw problem(502, '引擎 MCP 连接中断或请求超时。');
    }
  }

  const init = await rpc('initialize', {protocolVersion:protocol, capabilities:{}, clientInfo:{name:'game-production',version:'0.1'}});
  if (typeof init.protocolVersion !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(init.protocolVersion)) {
    throw problem(502, '引擎 MCP 未返回有效的协议版本。');
  }
  protocol = init.protocolVersion;
  await rpc('notifications/initialized', {}, true);
  const listed = await rpc('tools/list', {});
  const names = new Set((Array.isArray(listed.tools) ? listed.tools : []).map(tool => tool.name));
  for (const name of requiredTools) {
    if (!names.has(name)) throw problem(409, '当前引擎桥未提供 ' + name + ' 工具。');
  }
  return async (name, args) => {
    if (!requiredTools.includes(name)) throw problem(403, '该工具未获授权。');
    const result = await rpc('tools/call', { name, arguments: args });
    if (result.isError) {
      const conflict = result.structuredContent?.code === 'VERSION_CONFLICT';
      throw problem(conflict ? 409 : 502, conflict ? '编辑器已发生变化，请重新读取。' : '引擎执行失败：' + String(result.content?.find(c => c.type === 'text')?.text || name).slice(0,400));
    }
    if (result.structuredContent) return result.structuredContent;
    try { return JSON.parse(result.content?.find(c => c.type === 'text')?.text || '{}'); }
    catch { throw problem(502, '引擎保存回执格式无效。'); }
  };
}

export async function syncToEngine({environment, project, repo}) {
  const call = await connectEngine(environment, [APPLY_TOOL]);
  const models = Object.create(null);
  for (const object of project.scene.objects) {
    if (object.modelUrl && !Object.hasOwn(models, object.modelUrl)) {
      models[object.modelUrl] = repo.file(object.modelUrl).bytes.toString('base64');
    }
  }
  const witness = await call(APPLY_TOOL, {
    projectId: project.id, sceneVersion: project.scene.version, expectedEngineVersion: project.engineReceipt?.engineVersion ?? null,
    scene: project.scene, models
  });
  const version = witness?.engineVersion;
  if (witness?.projectId !== project.id || witness.sceneVersion !== project.scene.version ||
      !(Number.isSafeInteger(version) || (typeof version === 'string' && version.trim())) ||
      typeof witness.scenePath !== 'string' || !witness.scenePath.trim()) {
    throw problem(502, '引擎未返回匹配本次场景版本的保存凭据。');
  }
  return {engineVersion: String(version), sceneVersion: witness.sceneVersion, scenePath: witness.scenePath};
}
