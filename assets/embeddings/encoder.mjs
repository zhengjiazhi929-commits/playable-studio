import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { postGateway } from '../../capabilities/models/gateway.mjs';
const exec = promisify(execFile);
const source = fileURLToPath(new URL('./ChineseEmbedding.swift', import.meta.url));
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
}
