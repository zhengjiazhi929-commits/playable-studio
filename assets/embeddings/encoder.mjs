import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bgeInstalled, bgeCacheId, encodeBge } from './bge.mjs';
import { postGateway } from '../../capabilities/models/gateway.mjs';
const exec = promisify(execFile);
const source = fileURLToPath(new URL('./ChineseEmbedding.swift', import.meta.url));
const bgeQueryPrefix = '为这个句子生成表示以用于检索相关文章：';
const sha = (s) => createHash('sha256').update(s).digest('hex');

export class AssetEmbeddings {
  constructor(repo, env) {
    this.repo = repo;
    this.env = env;
    this.native = null;
    this.remote = Boolean(env.STUDIO_EMBEDDING_MODEL && env.STUDIO_MODEL_URL && env.STUDIO_MODEL_KEY);
  }
  async executable() {
    if (!this.native)
      this.native = (async () => {
        const dest = join(this.repo.directory, 'zh-embedding-v1');
        if (!existsSync(dest)) {
          const tmp = dest + '-' + randomUUID();
          await exec('swiftc', [source, '-o', tmp], { timeout: 90000 });
          renameSync(tmp, dest);
        }
        return dest;
      })().catch((e) => {
        this.native = null;
        throw e;
      });
    return this.native;
  }
  async encodeNative(texts) {
    const program = await this.executable();
    return new Promise((resolve, reject) => {
      const child = spawn(program, [], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 30000 });
      const chunks = [];
      child.stdout.on('data', (x) => chunks.push(x));
      child.on('error', reject);
      child.stdin.on('error', () => {});
      child.on('close', (code) => {
        if (code !== 0) return reject(Error('系统中文句向量模型不可用'));
        try {
          resolve(JSON.parse(Buffer.concat(chunks)));
        } catch (error) {
          reject(error);
        }
      });
      child.stdin.end(JSON.stringify(texts));
    });
  }
  get localProvider() {
    if (this.env.STUDIO_EMBEDDING_MODE === 'keywords') return null;
    if (bgeInstalled(this.env)) return 'bge';
    return process.platform === 'darwin' ? 'apple' : null;
  }

  label(provider) {
    if (provider === 'bge') return 'BAAI/bge-small-zh-v1.5';
    if (provider === 'apple') return 'Apple 中文句向量';
    if (provider === 'gateway') return '公司 Embedding · ' + this.env.STUDIO_EMBEDDING_MODEL;
    return '关键词';
  }

  async infer(input, provider) {
    if (provider === 'bge') return encodeBge(input, this.env);
    if (provider === 'apple') return this.encodeNative(input);
    const data = await postGateway(this.env, 'embeddings', {
      model: this.env.STUDIO_EMBEDDING_MODEL,
      input,
    });
    return data.data?.sort((a, b) => a.index - b.index).map((r) => r.embedding);
  }

  async vectors(query, passages, provider) {
    const texts = [query, ...passages];
    let namespace = 'apple:zh-sentence:v1';
    if (provider === 'gateway')
      namespace = 'gateway:' + this.env.STUDIO_MODEL_URL + '/' + this.env.STUDIO_EMBEDDING_MODEL;
    if (provider === 'bge') {
      namespace = bgeCacheId;
      // The Chinese BGE retrieval instruction is used only for the search query.
      texts[0] = bgeQueryPrefix + query;
    }
    const keys = texts.map((text) => sha(namespace + '|' + text));
    const out = keys.map((key) => this.repo.vector(key));
    const valid = (v) => Array.isArray(v) && v.length >= 2 && v.every(Number.isFinite) &&
      (provider !== 'bge' || (v.length === 512 && Math.abs(v.reduce((sum, n) => sum + n * n, 0) - 1) < 0.002));
    const missing = out.map((v, i) => valid(v) ? null : i).filter((i) => i !== null);
    if (!missing.length) return out;
    const vectors = await this.infer(missing.map((i) => texts[i]), provider);
    if (!Array.isArray(vectors) || vectors.length !== missing.length || !vectors.every(valid))
      throw Error('向量返回无效');
    for (const [j, i] of missing.entries()) {
      out[i] = vectors[j];
      this.repo.putVector(keys[i], out[i]);
    }
    return out;
  }
}
