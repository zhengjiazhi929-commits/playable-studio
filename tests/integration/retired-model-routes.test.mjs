import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudio } from '../../apps/api/server.mjs';

test('旧的逐资产拆件与零件模型接口均不存在', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'retired-model-routes-'));
  const app = createStudio({ directory, env: {} });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const project = app.harness.create({ title: '餐厅', brief: '汉堡机试做' });
  const saved = app.repo.get(project.id);
  const url = 'http://127.0.0.1:' + app.server.address().port + '/api/projects/' + project.id + '/';
  for (const path of ['segment-proposal', 'component-model']) {
    for (const method of ['GET', 'POST']) {
      const response = await fetch(url + path, method === 'GET' ? {} : {
        method, headers: { 'content-type': 'application/json' }, body: JSON.stringify({assetKey: 'burger-machine'}),
      });
      assert.equal(response.status, 404);
      await response.text();
    }
  }
  assert.deepEqual(app.repo.get(project.id), saved);
});
