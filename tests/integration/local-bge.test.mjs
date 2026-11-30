import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bgeInstalled } from '../../assets/embeddings/bge.mjs';
import { AssetSearch } from '../../assets/search.mjs';
import { Repository } from '../../storage/database.mjs';

// On machines with the optional weights, exercise the real encoder through the catalog API it serves.
test(
  '本地 BGE 按中文用途检索，重复查询复用缓存',
  {
    skip: bgeInstalled(process.env) ? false : '运行 npm run setup:bge 后验证真实推理',
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'studio-bge-catalog-'));
    const repo = new Repository(dir);
    t.after(async () => {
      repo.close();
      await rm(dir, { recursive: true, force: true });
    });
    for (const [id, name, description] of [
      ['cooler', '车载保冷箱', '有保温内胆，露营时可以冷藏饮料和水果。'],
      ['desk', '木质矮桌', '木纹桌面，配有四条短腿。'],
      ['umbrella', '户外太阳伞', '长柄支撑着展开的伞面，供人遮阴。'],
    ])
      repo.putCard({ id, version: 1, name, description });

    const search = new AssetSearch(repo, process.env);
    const query = '野餐时用什么装冰镇汽水？';
    const first = await search.find(query);
    assert.match(first.method, /BAAI\/bge-small-zh-v1\.5/);
    assert.doesNotMatch(first.method, /不可用/);
    assert.equal(first.assets[0].id, 'cooler');
    assert.ok(first.assets[0].semantic > first.assets[1].semantic);
    const stored = repo.db.prepare('SELECT vector FROM embeddings').all();
    assert.equal(stored.length, 4);
    for (const row of stored) assert.equal(JSON.parse(row.vector).length, 512);

    assert.deepEqual(await new AssetSearch(repo, process.env).find(query), first);
  },
);
