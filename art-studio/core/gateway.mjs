import { problem } from './db.mjs';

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
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + env.STUDIO_MODEL_KEY },
    body: JSON.stringify(body),
    signal: signal || AbortSignal.timeout(90000),
    redirect: 'error',
  });
  if (!response.ok)
    throw problem(502, '公司模型网关请求失败（HTTP ' + response.status + '）。', 'GATEWAY_ERROR');
  return response.json();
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
  const data = await postGateway(env, 'chat/completions', {
    model: role === 'scene' ? env.STUDIO_SCENE_MODEL || env.STUDIO_MODEL : env.STUDIO_MODEL,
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
