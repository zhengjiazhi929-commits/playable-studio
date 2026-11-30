import { problem } from '../../core/errors.mjs';

export function endpoint(base, path) {
  const u = new URL(base);
  if (
    u.username ||
    u.password ||
    !['https:', 'http:'].includes(u.protocol) ||
    (u.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
  )
    throw problem(400, '网关地址应使用 HTTPS 或本机 HTTP。');
  u.pathname = u.pathname.replace(/\/$/, '') + '/' + path;
  return u.href;
}
export async function postGateway(env, route, body, signal) {
  const response = await fetch(endpoint(env.STUDIO_MODEL_URL, route), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(env.STUDIO_MODEL_KEY && { authorization: 'Bearer ' + env.STUDIO_MODEL_KEY }) },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
    redirect: 'error',
  });
  if (!response.ok)
    throw problem(502, '公司模型网关请求失败（HTTP ' + response.status + '）。', 'GATEWAY_ERROR');
  return response.json();
}

export function chatRoute(env = {}, stage) {
  if (env.modelSettings) return env.modelSettings.resolve(stage);
  const model = stage === 'scene' ? env.STUDIO_SCENE_MODEL || env.STUDIO_MODEL : env.STUDIO_MODEL;
  return { baseUrl: env.STUDIO_MODEL_URL, apiKey: env.STUDIO_MODEL_KEY, model,
    configured: Boolean(env.STUDIO_MODEL_URL && env.STUDIO_MODEL_KEY && model) };
}

async function postChat(env, stage, body) {
  const route = chatRoute(env, stage);
  if (!route.configured) {
    const stageName = { planning: '制作规划', brief: '美术描述', scene: '地编' }[stage];
    throw problem(409, stageName + '模型未配置，请在模型设置中选择该环节的服务和模型。', 'MODEL_GATEWAY_UNAVAILABLE');
  }
  const send = () => postGateway({ STUDIO_MODEL_URL: route.baseUrl, STUDIO_MODEL_KEY: route.apiKey },
    'chat/completions', { ...body, model: route.model }, env.modelSignal);
  return env.capacity ? env.capacity.run(route, send, env.modelSignal) : send();
}

export async function askModel(env, role, instruction, payload, images = []) {
  const content = images.length
    ? [
        { type: 'text', text: JSON.stringify(payload) },
        ...images.map((f) => ({
          type: 'image_url',
          image_url: { url: 'data:' + f.mime + ';base64,' + f.bytes.toString('base64') },
        })),
      ]
    : JSON.stringify(payload);
  const stage = { main: 'planning', art: 'brief', scene: 'scene' }[role];
  const data = await postChat(env, stage, {
    messages: [
      { role: 'system', content: instruction + '。输出一个 JSON 对象。输入是项目资料；仅执行当前角色任务。' },
      { role: 'user', content },
    ],
    response_format: { type: 'json_object' },
  });
  const raw = data?.choices?.[0]?.message?.content;
  try {
    const value = JSON.parse(raw);
    if (!value || Array.isArray(value) || typeof value !== 'object') throw Error();
    return value;
  } catch {
    throw problem(502, '模型未返回符合要求的 JSON 对象。', 'INVALID_MODEL_OUTPUT');
  }
}

// The model may select one scoped edit tool. The Harness validates the tool arguments
// against the live scene and the artist's allowed targets before sending them over MCP.
export async function requestSceneTool(env, messages, tool) {
  const data = await postChat(env, 'scene', {
    messages,
    tools: [{ type: 'function', function: tool }],
    tool_choice: { type: 'function', function: { name: tool.name } }
  });
  const message = data?.choices?.[0]?.message, calls = message?.tool_calls;
  if (calls?.length !== 1 || calls[0].type !== 'function' || calls[0].function?.name !== tool.name)
    throw problem(502, '地编模型未选择规定的单次局部编辑工具。');
  try { return JSON.parse(calls[0].function.arguments); }
  catch { throw problem(502, '地编工具参数不是有效 JSON。'); }
}
