import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStudio } from '../../apps/api/server.mjs';

const first = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DAAAAEAQEARwbK3gAAAABJRU5ErkJggg==';
const second = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGNYxcBQD8IACvsCU4of8rkAAAAASUVORK5CYII=';
const file = (name, png = first) => ({ name, dataUrl: 'data:image/png;base64,' + png });

test('项目独立 PNG 素材按分类和名称保存版本，批次失败不写入、不改动生产记录', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'game-sprites-'));
  const app = createStudio({ directory, env: {} });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const makeProject = title => app.harness.create({ title, brief: '玩家可前往下一关。' });
  const original = makeProject('测试图库'), other = makeProject('另一个图库');
  const post = (category, files, id = original.id) => fetch(origin + '/api/projects/' + id + '/game-sprites', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ category, files }),
  });
  const coin = file('金币.png'), reward = file('奖励.png'), edited = file('金币.PNG', second);
  assert.equal((await post('玩法图标', [coin, reward])).status, 200);
  await Promise.all([post('玩法图标', [edited]), post('玩法图标', [edited])]);
  assert.equal((await post('货币', [coin])).status, 200);
  assert.equal((await post('货币', [edited], other.id)).status, 200);
  const saved = app.repo.get(original.id);
  assert.deepEqual(saved.gameSprites.map(item => [item.category, item.name, item.versions.length]),
    [['玩法图标', '金币', 2], ['玩法图标', '奖励', 1], ['货币', '金币', 1]]);
  const versions = saved.gameSprites[0].versions;
  assert.deepEqual(versions.map(v => [v.version, v.width, v.height]), [[1,1,1], [2,2,1]]);
  const bytes = await fetch(origin + versions[0].url);
  assert.equal(bytes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), Buffer.from(first, 'base64'));
  assert.equal(app.repo.get(other.id).gameSprites[0].versions.length, 1);
  assert.deepEqual(saved.tasks, original.tasks);
  assert.deepEqual(saved.artifacts, original.artifacts);
  assert.deepEqual(saved.spec, original.spec);
  assert.equal(saved.status, original.status);
  assert.deepEqual(app.repo.approvals(original.id), []);
  assert.equal((await post('错误批次', [coin, file('坏图.png', second.slice(0, -12))])).status, 422);
  assert.equal((await post('重复', [coin, coin])).status, 422);
  assert.deepEqual(app.repo.get(original.id), saved);
});
