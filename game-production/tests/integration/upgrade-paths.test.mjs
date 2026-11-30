import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Repository } from '../../storage/database.mjs';
import { cliSettings, createStudio } from '../../apps/api/server.mjs';

test('升级后可读取原项目，已有新目录数据库或显式设置时优先采用', async (t) => {
  const checkout = await mkdtemp(join(tmpdir(), 'game-production-upgrade-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  const app = join(checkout, 'game-production');
  const previous = join(checkout, 'art-studio');
  const newData = join(app, '.art-data');
  const oldData = join(previous, '.art-data');
  await mkdir(newData, { recursive: true });
  assert.equal(cliSettings(app, {}).directory, newData);

  const old = new Repository(oldData);
  try {
    old.create({ id: 'existing', status: 'draft', title: '原有项目', updatedAt: '2026-11-01' });
  } finally {
    old.close();
  }
  const studio = createStudio(cliSettings(app, {}));
  try {
    assert.equal(studio.repo.get('existing').title, '原有项目');
    assert.equal(studio.repo.directory, oldData);
  } finally {
    await studio.close();
  }
  const fresh = new Repository(newData);
  fresh.close();
  assert.equal(cliSettings(app, {}).directory, newData);
  assert.equal(cliSettings(app, { STUDIO_DATA_DIR: './custom' }).directory, resolve('custom'));

  await writeFile(join(previous, '.env'), 'STUDIO_DATA_DIR=./legacy-data\nOLD_SETTING=present\nPORT=4390\n');
  assert.equal(cliSettings(app, {}).directory, join(previous, 'legacy-data'));
  assert.equal(cliSettings(app, { PORT: '9000' }).env.PORT, '9000');
  await writeFile(join(app, '.env'), 'PORT=4391\n');
  const selected = cliSettings(app, {});
  assert.equal(selected.env.PORT, '4391');
  assert.equal(selected.env.OLD_SETTING, undefined);
  assert.equal(selected.directory, newData);
});
