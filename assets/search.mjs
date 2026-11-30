import { AssetEmbeddings } from './embeddings/encoder.mjs';
import { problem } from '../core/errors.mjs';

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
    this.embeddings = new AssetEmbeddings(repo, env);
    this.name = process.platform === 'darwin' ? 'Apple 中文句向量' : '关键词';
  }
  get remote() {
    return this.embeddings.remote;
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
        vectors = await this.embeddings.vectors([needle, ...cards.map(aliasText)], true);
        method = '公司 Embedding + 关键词';
      } else if (process.platform === 'darwin') {
        vectors = await this.embeddings.vectors([needle, ...cards.map(aliasText)], false);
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
