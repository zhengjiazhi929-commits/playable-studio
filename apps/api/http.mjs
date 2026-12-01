import { problem } from '../../core/errors.mjs';
import { compactSceneFields } from '../../storage/model-geometry.mjs';

export async function body(req, maxBytes = 48 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw problem(413, '上传大小超出限制。');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (!data || Array.isArray(data) || typeof data !== 'object') throw Error();
    return data;
  } catch {
    throw problem(400, '请求需要一个 JSON 对象。');
  }
}
export function send(res, status, bytes, type, extra = {}) {
  res.writeHead(status, {
    'content-type': type,
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
    ...extra,
  });
  res.end(bytes);
}
export const json = (res, v, code = 200) => send(res, code, JSON.stringify(v, compactSceneFields), 'application/json; charset=utf-8');
