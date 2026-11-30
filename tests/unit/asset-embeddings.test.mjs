import { matchAsset } from '../../agents/planning/decide-reuse.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AssetEmbeddings } from '../../assets/embeddings/encoder.mjs';
import { AssetSearch } from '../../assets/search.mjs';

function repository() {
  const cache = new Map();
  return {
    cache,
    vector: (key) => cache.get(key),
    putVector: (key, v) => cache.set(key, v),
    cards: () => [{ id: 'sunshade', source: 'upload', name: '沙滩伞' }],
  };
}
const env = {
  STUDIO_MODEL_URL: 'https://example.test',
  STUDIO_MODEL_KEY: 'mock',
  STUDIO_EMBEDDING_MODEL: 'remote',
};
const unitVector = (axis) => Array.from({ length: 512 }, (_, i) => Number(i === axis));

test('BGE 指令只用于查询，复用已有卡片向量并隔离不同模型的缓存', async (t) => {
  const repo = repository(),
    encoder = new AssetEmbeddings(repo, env);
  const encoded = t.mock.method(encoder, 'infer', async (texts, provider) =>
    texts.map((_, i) => (provider === 'bge' ? unitVector(i) : [1, 0])),
  );
  const first = await encoder.vectors('沙滩伞', ['沙滩伞'], 'bge');
  assert.deepEqual(encoded.mock.calls[0].arguments, [
    ['为这个句子生成表示以用于检索相关文章：沙滩伞', '沙滩伞'],
    'bge',
  ]);
  assert.notDeepEqual(first[0], first[1]);
  assert.deepEqual(await encoder.vectors('沙滩伞', ['沙滩伞'], 'bge'), first);
  assert.equal(encoded.mock.callCount(), 1);

  await encoder.vectors('海边遮阴', ['沙滩伞'], 'bge');
  assert.deepEqual(encoded.mock.calls[1].arguments[0], ['为这个句子生成表示以用于检索相关文章：海边遮阴']);
  await encoder.vectors('沙滩伞', ['沙滩伞'], 'gateway');
  assert.deepEqual(encoded.mock.calls[2].arguments, [['沙滩伞', '沙滩伞'], 'gateway']);
  assert.equal(repo.cache.size, 4);
});

test('BGE 校验新向量，遇到损坏的缓存条目只补算该条目', async (t) => {
  const repo = repository(),
    encoder = new AssetEmbeddings(repo, {});
  const encoded = t.mock.method(encoder, 'infer', async () => [unitVector(0), [1, 0]]);
  await assert.rejects(encoder.vectors('伞', ['商品'], 'bge'), /向量返回无效/);
  assert.equal(repo.cache.size, 0);
  encoded.mock.mockImplementation(async () => [unitVector(0), unitVector(1)]);
  await encoder.vectors('伞', ['商品'], 'bge');
  const passageKey = [...repo.cache.keys()].at(-1);
  repo.cache.set(passageKey, Array(512).fill(0));
  encoded.mock.mockImplementation(async (texts) => texts.map(() => unitVector(1)));
  await encoder.vectors('伞', ['商品'], 'bge');
  assert.deepEqual(encoded.mock.calls.at(-1).arguments[0], ['商品']);
  assert.deepEqual(repo.cache.get(passageKey), unitVector(1));
});

test('本地目录使用 BGE，公司模式优先公司向量接口，失败时按实际方式报告', async (t) => {
  const search = new AssetSearch(repository(), env);
  t.mock.getter(search.embeddings, 'localProvider', () => 'bge');
  const calls = t.mock.method(search.embeddings, 'vectors', async () => [
    [1, 0],
    [1, 0],
  ]);
  assert.deepEqual(search.backends, {
    local: 'BAAI/bge-small-zh-v1.5',
    connected: '公司 Embedding · remote',
  });
  assert.match((await search.find('沙滩用来遮阳的伞')).method, /bge-small-zh/);
  assert.equal(calls.mock.calls.at(-1).arguments[2], 'bge');
  await search.find('遮阳伞', { connected: true });
  assert.equal(calls.mock.calls.at(-1).arguments[2], 'gateway');
  search.embeddings.remote = false;
  await search.find('遮阳伞', { connected: true });
  assert.equal(calls.mock.calls.at(-1).arguments[2], 'bge');
  calls.mock.mockImplementation(async () => {
    throw Error('unavailable');
  });
  assert.match((await search.find('遮阳伞')).method, /^关键词（本次 BAAI\/bge-small-zh-v1\.5 不可用）$/);
  await assert.rejects(search.find('遮阳伞', { connected: true }), {
    status: 503,
    code: 'EMBEDDING_UNAVAILABLE',
  });
});

test('BGE 同义候选可进入复核，分件冲突仍需新做，低词面分不能直接复用', async () => {
  const asset = { id: 'cooler', kind: 'prop', name: '野餐时存放冰镇饮料的箱子', parts: ['body'] };
  const card = {
    id: 'item',
    version: 1,
    kind: 'prop',
    name: '带轮保冷箱',
    parts: ['body'],
    score: 0.48,
    semantic: 0.65,
  };
  const search = { find: async () => ({ assets: [card], method: 'BGE + 关键词', semanticProvider: 'bge' }) };
  const project = { mode: 'local' };
  const match = await matchAsset(asset, project, search, {});
  assert.equal(match.status, 'review');
  assert.deepEqual(
    match.candidates.map((c) => c.id),
    ['item'],
  );
  assert.equal((await matchAsset({ ...asset, parts: ['body', 'lid'] }, project, search, {})).status, 'new');
});
