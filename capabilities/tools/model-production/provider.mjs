import { hasMediaSignature } from './media-format.mjs';
import { MAX_MODEL_INPUT_IMAGES, MODEL_VIEW_LABELS } from '../../../shared/model-views.js';

/**
 * Generic company media gateway contract (not a vendor SDK).
 * POST <baseUrl>/jobs receives {stage, model?, asset, instructions?, inputs:[{role,mime,base64,view?}]}.
 * Idempotency-Key is persisted by the caller across resumptions; servers must honour it.
 * GET <baseUrl>/jobs/<id> resumes a job without submitting again.
 * Both endpoints return {id,status:"waiting"|"done"|"failed",error?,files?:[{mime,base64|url}]}.
 * URLs must be on the configured gateway origin. Gateways should proxy vendor files when necessary.
 */
const formats = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/webp', 'webp'],
  ['model/gltf-binary', 'glb'],
]);
const validID = (value) => typeof value === 'string' && /^[a-z\d][a-z\d_.:-]{0,179}$/i.test(value);
const stages = new Map([
  ['concept', ['reference']],
  ['model', ['concept']],
]);
const MAX_FILE = 48 * 1024 * 1024,
  MAX_JOB = 64 * 1024 * 1024,
  MAX_ENVELOPE = Math.ceil(MAX_JOB / 3) * 4 + 256 * 1024;
const safeHttpHost = (host) => ['localhost', '127.0.0.1', '[::1]'].includes(host);

export class MediaGatewayError extends Error {
  constructor(message, { status = 0, retryable = false } = {}) {
    super(message);
    this.name = 'MediaGatewayError';
    this.status = status;
    this.retryable = retryable;
  }
}

async function boundedBytes(response, limit) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new MediaGatewayError('媒体服务返回的数据超过容量限制。');
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new MediaGatewayError('媒体服务返回的数据超过容量限制。');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

function normalizeMedia(file, bytes) {
  if (!formats.has(file.mime) || !hasMediaSignature(bytes, file.mime))
    throw new MediaGatewayError('媒体文件格式或签名与声明不一致。');
  return { bytes, mime: file.mime, ext: formats.get(file.mime) };
}

export function validateModelViews(inputs, maxInputImages = 1) {
  if (inputs.length > maxInputImages)
    throw new MediaGatewayError(maxInputImages === 1
      ? '当前 3D 模型仅支持一张资产概念图。请采用单图或更换支持多视角的模型。'
      : '当前 3D 模型最多支持 ' + maxInputImages + ' 张输入图，请减少视图或更换模型。');
  const directions = new Set();
  for (const [index, input] of inputs.entries()) {
    if (input?.role !== 'concept' || input.part !== undefined)
      throw new MediaGatewayError('3D 建模需要完整资产的概念图。');
    if (inputs.length === 1 && input.view === undefined) continue;
    const view = input.view;
    if (typeof view !== 'string' || !Object.hasOwn(MODEL_VIEW_LABELS, view) ||
        (view === 'unknown' && index !== 0) || directions.has(view))
      throw new MediaGatewayError('每张视角图需指定不同的拍摄方向，主图可以使用“角度未指定”。');
    directions.add(view);
  }
}

export function createArtProvider({ baseUrl, apiKey = '', fetchImpl = fetch, timeoutMs = 30000, maxInputImages = 1 } = {}) {
  let service;
  try {
    service = new URL(baseUrl);
  } catch {
    throw new MediaGatewayError('请配置有效的媒体服务地址。');
  }
  if (
    service.username ||
    service.password ||
    service.hash ||
    service.search ||
    (service.protocol !== 'https:' && !(service.protocol === 'http:' && safeHttpHost(service.hostname)))
  )
    throw new MediaGatewayError('媒体服务地址须为 HTTPS 或本机 HTTP，且不含凭据或查询参数。');
  if (typeof apiKey !== 'string' || /[\r\n]/.test(apiKey))
    throw new MediaGatewayError('媒体服务密钥格式错误。');
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new MediaGatewayError('媒体服务超时参数无效。');
  if (!Number.isSafeInteger(maxInputImages) || maxInputImages < 1 || maxInputImages > MAX_MODEL_INPUT_IMAGES)
    throw new MediaGatewayError('媒体服务的图生 3D 输入图上限无效。');
  const base = service.href.replace(/\/+$/, ''),
    auth = apiKey ? { authorization: 'Bearer ' + apiKey } : {};

  async function fetchBytes(url, options, limit) {
    try {
      const response = await fetchImpl(url, {
        ...options,
        redirect: 'error',
        signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new MediaGatewayError('媒体服务返回 HTTP ' + response.status + '。', {
          status: response.status,
          retryable: response.status >= 500 || [408, 429].includes(response.status),
        });
      }
      return await boundedBytes(response, limit);
    } catch (error) {
      if (error instanceof MediaGatewayError) throw error;
      throw new MediaGatewayError('媒体服务连接中断或超时。', { retryable: true });
    }
  }

  async function jobResponse(url, options, expectedId, statusOnly = false) {
    const bytes = await fetchBytes(url, options, MAX_ENVELOPE);
    let data;
    try {
      data = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new MediaGatewayError('媒体服务响应不是有效 JSON。');
    }
    if (!validID(data?.id) || (expectedId && data.id !== expectedId))
      throw new MediaGatewayError('媒体服务返回了无效或不匹配的任务 ID。');
    if (!['waiting', 'done', 'failed'].includes(data.status))
      throw new MediaGatewayError('媒体服务返回了未知任务状态。');
    const result = { id: data.id, status: data.status, files: [] };
    if (data.status === 'failed') {
      // Provider details may contain filenames, presigned URLs or credentials; show only a bounded diagnostic.
      result.error =
        typeof data.error === 'string'
          ? data.error
              .replace(/https?:\/\/\S+|Bearer\s+\S+/gi, '[已省略]')
              .replaceAll(apiKey || '\u0000', '[已省略]')
              .slice(0, 500)
          : '媒体任务失败。';
      return result;
    }
    if (data.status === 'waiting' || statusOnly) return result;
    try {
      result.files = await outputFiles(data, options.signal);
    } catch (error) {
      // Polling the same completed job can retry a failed file download without
      // paying for a second generation or holding a render slot.
      error.finishedJobId = result.id;
      throw error;
    }
    return result;
  }

  async function outputFiles(data, signal) {
    const files = [];
    if (!Array.isArray(data.files) || data.files.length === 0 || data.files.length > 64)
      throw new MediaGatewayError('已完成的媒体任务缺少可用产物。');
    let total = 0;
    for (const file of data.files) {
      if (!file || !formats.has(file.mime)) throw new MediaGatewayError('媒体服务返回的文件类型不受支持。');
      if (file.part !== undefined) throw new MediaGatewayError('媒体服务应返回完整资产的产物。');
      let content;
      if (typeof file.base64 === 'string' && file.url === undefined) {
        if (
          file.base64.length > Math.ceil(MAX_FILE / 3) * 4 ||
          !file.base64.length ||
          file.base64.length % 4 !== 0 ||
          !/^[A-Za-z\d+/]+={0,2}$/.test(file.base64)
        )
          throw new MediaGatewayError('内嵌媒体数据编码无效或过大。');
        content = Buffer.from(file.base64, 'base64');
      } else if (typeof file.url === 'string' && file.base64 === undefined) {
        let artifact;
        try {
          artifact = new URL(file.url, base + '/');
        } catch {
          throw new MediaGatewayError('媒体产物地址无效。');
        }
        if (artifact.origin !== service.origin || artifact.username || artifact.password || artifact.hash)
          throw new MediaGatewayError('产物地址必须属于已配置的媒体服务。');
        content = await fetchBytes(
          artifact.href,
          { headers: { ...auth, accept: file.mime }, signal },
          Math.min(MAX_FILE, MAX_JOB - total),
        );
      } else throw new MediaGatewayError('媒体文件必须提供内嵌数据或同源下载地址。');
      total += content.length;
      if (content.length > MAX_FILE || total > MAX_JOB) throw new MediaGatewayError('媒体产物超过容量限制。');
      files.push(normalizeMedia(file, content));
    }
    return files;
  }

  return {
    async submit({ stage, model, asset, inputs, idempotencyKey, instructions } = {}, { signal } = {}) {
      if (!stages.has(stage) || !validID(idempotencyKey))
        throw new MediaGatewayError('媒体任务种类或幂等键无效。');
      if (!asset || typeof asset.id !== 'string' || !asset.id.trim())
        throw new MediaGatewayError('媒体任务缺少资产 ID。');
      if (
        !Array.isArray(inputs) ||
        !inputs.length ||
        inputs.length > 64 ||
        !inputs.some((f) => stages.get(stage).includes(f?.role))
      )
        throw new MediaGatewayError('概念图任务需要风格参考图，3D 模型任务需要至少一张资产概念图。');
      if (inputs.some(input => input?.part !== undefined))
        throw new MediaGatewayError('媒体任务需要完整资产的图像。');
      if (stage === 'model') validateModelViews(inputs, maxInputImages);
      let total = 0;
      const list = inputs.map((input) => {
        if (
          !input ||
          !['reference', 'concept'].includes(input.role) ||
          !['image/png', 'image/jpeg', 'image/webp'].includes(input.mime) ||
          !(input.bytes instanceof Uint8Array)
        )
          throw new MediaGatewayError('媒体输入必须是带角色的实际图像字节。');
        const content = Buffer.from(input.bytes);
        total += content.length;
        if (content.length > MAX_FILE || total > MAX_JOB)
          throw new MediaGatewayError('媒体输入超过容量限制。');
        normalizeMedia(input, content);
        return {
          role: input.role,
          ...(stage === 'model' && inputs.length > 1 && { view: input.view }),
          mime: input.mime,
          base64: content.toString('base64'),
        };
      });
      const request = {
        stage,
        ...(model && { model }),
        asset,
        inputs: list,
        ...(typeof instructions === 'string' && instructions ? { instructions } : {}),
      };
      return jobResponse(base + '/jobs', {
        method: 'POST',
        signal,
        headers: { ...auth, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
        body: JSON.stringify(request),
      }).catch(error => {
        error.submissionAttempted = true;
        throw error;
      });
    },
    async poll(id, { signal, statusOnly = false } = {}) {
      if (!validID(id)) throw new MediaGatewayError('媒体任务 ID 格式无效。');
      return jobResponse(
        base + '/jobs/' + encodeURIComponent(id),
        { headers: { ...auth, accept: 'application/json' }, signal },
        id,
        statusOnly,
      );
    },
  };
}
