import { createHash } from 'node:crypto';
import { problem } from '../../core/errors.mjs';
import { endpoint } from './gateway.mjs';
import { catalogFetcher } from './catalog-transport.mjs';

const maxCatalogBytes = 2 * 1024 * 1024;
const missingCatalog = () =>
  problem(502, '此地址未提供模型列表，请核对供应商的 API 根地址与目录接口。', 'CATALOG_ENDPOINT_MISSING');

// The sealed key changes on every credential/endpoint replacement and is bound to the service ID and URL.
export const catalogCredentialTag = sealedKey => createHash('sha256').update(sealedKey).digest('hex');

async function requestCatalog(provider, path, signal, read) {
  let payload;
  try {
    const response = await read(endpoint(provider.baseUrl, path), {
      headers: { accept: 'application/json', authorization: 'Bearer ' + provider.apiKey },
      redirect: 'manual',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ([401, 403].includes(response.status))
        throw problem(502, '供应商拒绝读取模型列表，请核对 API Key 和模型列表的访问权限。', 'CATALOG_FORBIDDEN');
      if ([404, 405].includes(response.status)) throw missingCatalog();
      if (response.status >= 300 && response.status < 400)
        throw problem(502, '模型列表地址发生重定向，请填写供应商的最终 API 根地址。');
      const code = [408, 429, 500, 502, 503, 504].includes(response.status) ? 'CATALOG_TEMPORARY' : 'CATALOG_UPSTREAM_ERROR';
      throw problem(502, '读取供应商模型列表失败（HTTP ' + response.status + '），请稍后点「重新读取列表」。', code);
    }
    if (/^text\/html\b/i.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel();
      throw missingCatalog();
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body || []) {
      bytes += chunk.length;
      if (bytes > maxCatalogBytes) throw problem(502, '供应商返回的模型列表超过 2 MB，请联系服务管理员。');
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks, bytes).toString('utf8').trim();
    if (/^(?:<!doctype\s+html\b|<html\b)/i.test(body)) throw missingCatalog();
    payload = JSON.parse(body);
  } catch (error) {
    if (error.status) throw error;
    if (signal.aborted) throw problem(504, '读取模型列表超时，请点「重新读取列表」重试。', 'CATALOG_TEMPORARY');
    if (error instanceof SyntaxError)
      throw problem(502, '此地址返回的内容无法识别为模型列表，请核对供应商的 API 根地址。');
    throw problem(502, '未能连接到供应商的模型列表，请检查服务地址和网络后重试。', 'CATALOG_TEMPORARY');
  }

  const rows = Array.isArray(payload) ? payload : payload?.data ?? payload?.models;
  if (!Array.isArray(rows))
    throw problem(502, '供应商返回的格式不含模型列表，请核对该服务是否支持模型目录。');
  const ids = new Set();
  for (const row of rows) {
    const id = typeof row === 'string' ? row : row?.id;
    if (typeof id === 'string' && id.trim() && id.length <= 240 && !/[\u0000-\u001f\u007f]/u.test(id))
      ids.add(id.trim());
  }
  return { models: [...ids] };
}

async function discover(provider, env) {
  const read = catalogFetcher(provider.baseUrl, env, maxCatalogBytes);
  const signal = AbortSignal.timeout(10000);
  try {
    return await requestCatalog(provider, 'models', signal, read);
  } catch (error) {
    if (error.code !== 'CATALOG_ENDPOINT_MISSING' || new URL(provider.baseUrl).pathname !== '/') throw error;
    const catalog = await requestCatalog(provider, 'v1/models', signal, read);
    return { ...catalog, catalogPath: '/v1/models' };
  }
}

export class ModelCatalog {
  constructor(settings) {
    this.settings = settings;
    this.pending = new Map();
  }

  list(id) {
    const state = this.settings.state();
    const saved = state.providers.find(p => p.id === id);
    if (!saved) throw problem(404, '服务尚未保存，请先保存模型设置。');
    const provider = this.settings.savedProvider(id, state);
    if (!provider.apiKey) throw problem(409, '请重新填写并保存这个服务的 API Key。');
    const tag = catalogCredentialTag(saved.sealedKey);
    if (!this.pending.has(tag)) {
      const pending = this.refresh(provider, saved.sealedKey, tag).finally(() => this.pending.delete(tag));
      this.pending.set(tag, pending);
    }
    return this.pending.get(tag);
  }

  async refresh(provider, sealedKey, tag) {
    const id = provider.providerId, repo = this.settings.repo;
    const assertCurrent = () => {
      if (this.settings.state().providers.find(p => p.id === id)?.sealedKey !== sealedKey)
        throw problem(409, '这个服务的配置刚刚变更，请重新读取模型列表。');
    };
    let catalog;
    try {
      catalog = await discover(provider, this.settings.env);
    } catch (error) {
      assertCurrent();
      if (error.code === 'CATALOG_FORBIDDEN') repo.deleteProviderCatalog(id);
      if (error.code === 'CATALOG_TEMPORARY') {
        const previous = repo.providerCatalog(id, tag);
        if (previous) return { ...previous, stale: true };
      }
      throw error;
    }
    assertCurrent();
    repo.putProviderCatalog(id, tag, catalog);
    return catalog;
  }
}
