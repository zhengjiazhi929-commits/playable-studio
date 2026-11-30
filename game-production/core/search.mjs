import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { postGateway } from './gateway.mjs';
import { problem } from './db.mjs';
const exec = promisify(execFile);
const source = fileURLToPath(new URL('./ChineseEmbedding.swift', import.meta.url));
const sha = (s) => createHash('sha256').update(s).digest('hex');
const aliasText = (c) =>
  [
    c.name,
    ...(c.tags || []),
    ...(c.parts || []),
    c.description,
    c.styleVersion,
    ...(c.requirements?.colors || []),
    ...(c.requirements?.excludedColors || []).map((color) => '禁用 ' + color),
    ...(c.requirements?.uses || []),
    ...(c.requirements?.excludedUses || []).map((use) => '禁止用于 ' + use),
    ...(c.requirements?.details || []),
  ]
    .filter(Boolean)
    .join(' ');
const fold = (s) => s.trim().toLowerCase().replace(/\s+/g, '');
function overlap(a, b) {
  const grams = (s) =>
    new Set(Array.from(fold(s)).flatMap((c, i, chars) => (i + 1 < chars.length ? [c + chars[i + 1]] : [])));
  const aa = grams(a),
    bb = grams(b);
  return aa.size && bb.size ? [...aa].filter((k) => bb.has(k)).length / Math.sqrt(aa.size * bb.size) : 0;
}
function cosine(a, b) {
  if (!a?.length || a.length !== b?.length) return 0;
  let d = 0,
    aa = 0,
    bb = 0;
  for (let i = 0; i < a.length; i++) {
    d += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return aa && bb ? d / Math.sqrt(aa * bb) : 0;
}
export class AssetSearch {
  constructor(repo, env) {
    this.repo = repo;
    this.env = env;
    this.native = null;
    this.remote = Boolean(env.STUDIO_EMBEDDING_MODEL && env.STUDIO_MODEL_URL && env.STUDIO_MODEL_KEY);
    this.name = process.platform === 'darwin' ? 'Apple 中文句向量' : '关键词';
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
  async vectors(texts, remote) {
    const model = remote
      ? 'gateway:' + this.env.STUDIO_MODEL_URL + '/' + this.env.STUDIO_EMBEDDING_MODEL
      : 'apple:zh-sentence:v1';
    const keys = texts.map((t) => sha(model + '|' + t)),
      out = keys.map((k) => this.repo.vector(k));
    const missing = out.map((v, i) => (v ? null : i)).filter((i) => i !== null);
    if (!missing.length) return out;
    const input = missing.map((i) => texts[i]);
    let vectors;
    if (remote) {
      const data = await postGateway(this.env, 'embeddings', {
        model: this.env.STUDIO_EMBEDDING_MODEL,
        input,
      });
      vectors = data.data?.sort((a, b) => a.index - b.index).map((r) => r.embedding);
    } else vectors = await this.encodeNative(input);
    if (
      vectors?.length !== input.length ||
      vectors.some((v) => !Array.isArray(v) || v.length < 2 || !v.every(Number.isFinite))
    )
      throw Error('向量返回无效');
    for (const [j, i] of missing.entries()) {
      out[i] = vectors[j];
      this.repo.putVector(keys[i], out[i]);
    }
    return out;
  }
  async find(query, { connected = false, limit = 8, name = query } = {}) {
    const latest = new Map();
    for (const c of this.repo.cards())
      if (!(connected && c.source === 'fixture') && !latest.has(c.id)) latest.set(c.id, c);
    const cards = [...latest.values()];
    const needle = query.trim().slice(0, 1200);
    if (!needle) return { assets: cards.slice(0, 100), method: '资产目录' };
    if (!cards.length) return { assets: [], method: '资产目录为空' };
    let method = '关键词',
      vectors = null;
    try {
      if (connected && this.remote) {
        vectors = await this.vectors([needle, ...cards.map(aliasText)], true);
        method = '公司 Embedding + 关键词';
      } else if (process.platform === 'darwin') {
        vectors = await this.vectors([needle, ...cards.map(aliasText)], false);
        method = this.name + ' + 关键词';
      }
    } catch (error) {
      if (connected) throw problem(503, '语义检索暂不可用，请恢复向量服务后重试。', 'EMBEDDING_UNAVAILABLE');
      method = '关键词（本机句向量未就绪）';
    }
    if (connected && !vectors) throw problem(503, '公司模式需要配置 Embedding，或在本机启用中文句向量。');
    const assets = cards
      .map((c, i) => {
        const literal = [c.name, ...(c.tags || [])].some((s) => fold(s) === fold(name));
        const semantic = Math.max(0, cosine(vectors?.[0], vectors?.[i + 1]));
        const lexical = overlap(needle, aliasText(c));
        const similarity = vectors ? 0.72 * semantic + 0.28 * lexical : lexical;
        const score = literal ? (name === query ? 1 : 0.7 + 0.3 * similarity) : similarity;
        return { ...c, semantic: +semantic.toFixed(4), score: +score.toFixed(4), exact: literal };
      })
      .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
      .slice(0, limit);
    return { assets, method };
  }
}
