import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Repository } from '../../storage/database.mjs';
import { cliSettings, createStudio } from '../../apps/api/server.mjs';
import { migrateWholeAssetTasks } from '../../workflows/model-production.mjs';

test('旧项目只迁移场景的资产分解方案，保留来源图、版本和修改时间', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'scene-breakdown-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = 'legacy-scene', updatedAt = '2026-11-01T00:00:00Z';
  const original = new Repository(dir);
  const record = { assetKey: 'shop', version: 1, conceptArtifactId: 'concept:shop',
    conceptUrl: '/files/whole', url: '/files/map', parts: ['地板'], partImages: [{ name: '地板', url: '/files/floor' }] };
  const fixture = { id, updatedAt, spec: { assets: [{ id: 'shop', kind: 'environment' }, { id: 'oven', kind: 'prop' }] },
    artifacts: [{ kind: 'model', assetKey: 'oven' }],
    segmentProposals: [record, { ...record, assetKey: 'oven' }], componentModels: [{ assetKey: 'oven' }],
    events: [{ step: 'segment-proposal', assetKey: 'shop', version: 1 },
      { step: 'segment-proposal', assetKey: 'oven' }, { step: 'component-model', assetKey: 'oven' }, { kind: 'run' }] };
  try { original.create(fixture); } finally { original.close(); }
  for (let pass = 0; pass < 2; pass++) {
    const repo = new Repository(dir);
    try {
      const migrated = repo.get(id);
      assert.deepEqual(migrated.sceneBreakdowns, [{ sceneKey: 'shop', version: 1, conceptArtifactId: 'concept:shop',
        conceptUrl: '/files/whole', url: '/files/map', assetNames: ['地板'], assetImages: record.partImages }]);
      assert.equal('componentModels' in migrated || 'segmentProposals' in migrated, false);
      assert.deepEqual(migrated.events, [{ step: 'scene-breakdown', taskKey: 'scene-breakdown:shop',
        sceneKey: 'shop', version: 1 }, { kind: 'run' }]);
      assert.deepEqual(migrated.artifacts, fixture.artifacts);
      assert.deepEqual(migrated.spec, fixture.spec);
      assert.equal(migrated.updatedAt, updatedAt);
      assert.equal(repo.list()[0].updatedAt, updatedAt);
    } finally { repo.close(); }
  }
});

test('旧生产任务改用整图依赖，保留完成的模型，只暂停已提交的分件模型', () => {
  const rows = [
    { id: 'oven', parts: ['body','door'], status: 'waiting', requestKey: 'old.oven', remote: { id: 'old-multipart' } },
    { id: 'lift', parts: ['body','door'], status: 'queued', requestKey: 'ambiguous-post' },
    { id: 'cashier', parts: ['body','cap'], status: 'queued' },
    { id: 'fridge', parts: ['body','door'], status: 'done', requestKey: 'completed' },
    { id: 'counter', parts: ['body'], status: 'waiting', requestKey: 'old.counter', remote: { id: 'one-whole-concept' } },
  ];
  const assets = rows.map(({ id, parts }) => ({ id, parts }));
  const ref = { id: 'artist-approved-glb', assetKey: 'fridge', kind: 'model' };
  const project = { spec: { assets }, artifacts: [ref], tasks: rows.flatMap(({ id, parts, ...state }) => [
    { key: 'concept:' + id, op: 'concept', assetKey: id, status: 'done' },
    { key: 'segment:' + id, op: 'segment', assetKey: id, status: 'done' },
    { key: 'model:' + id, op: 'model', assetKey: id, deps: ['segment:' + id], ...state },
  ]) };
  migrateWholeAssetTasks(project);
  assert.ok(project.tasks.every(t => t.op !== 'segment'));
  const model = id => project.tasks.find(t => t.key === 'model:' + id);
  for (const { id } of assets) assert.deepEqual(model(id).deps, ['concept:' + id]);
  for (const id of ['oven','lift']) {
    assert.equal(model(id).status, 'blocked');
    assert.equal(model(id).remote, null);
    assert.equal(model(id).requestKey, null);
    assert.equal(model(id).repairs, 1);
  }
  assert.equal(model('cashier').status, 'queued');
  assert.equal(model('fridge').status, 'done');
  assert.deepEqual(project.artifacts, [ref]);
  assert.equal(model('counter').status, 'waiting');
  assert.equal(model('counter').remote.id, 'one-whole-concept');
  const migrated = structuredClone(project);
  migrateWholeAssetTasks(project);
  assert.deepEqual(project, migrated);
});

test('升级后可读取原项目，已有新目录数据库或显式设置时优先采用', async (t) => {
  const checkout = await mkdtemp(join(tmpdir(), 'game-production-upgrade-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  const app = join(checkout, 'repo');
  const previous = join(app, 'art-studio');
  const recent = join(app, 'game-production');
  const newData = join(app, '.art-data');
  const oldData = join(previous, '.art-data');
  const recentData = join(recent, '.art-data');
  await mkdir(newData, { recursive: true });
  // A sibling project with the old name must never supply this checkout's settings or data.
  const sibling = join(checkout, 'art-studio');
  await mkdir(join(sibling, '.art-data'), { recursive: true });
  await writeFile(join(sibling, '.env'), 'PORT=4999\n');
  await writeFile(join(sibling, '.art-data/studio.sqlite'), '');
  assert.equal(cliSettings(app, {}).directory, newData);
  assert.equal(cliSettings(app, {}).env.PORT, undefined);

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
  const recentRepo = new Repository(recentData);
  try {
    recentRepo.create({ id: 'recent', status: 'draft', title: '上版项目', updatedAt: '2026-11-29' });
  } finally {
    recentRepo.close();
  }
  const upgraded = createStudio(cliSettings(app, {}));
  try {
    assert.equal(upgraded.repo.directory, recentData);
    assert.equal(upgraded.repo.get('recent').title, '上版项目');
  } finally {
    await upgraded.close();
  }
  const fresh = new Repository(newData);
  fresh.close();
  assert.equal(cliSettings(app, {}).directory, newData);
  assert.equal(cliSettings(app, { STUDIO_DATA_DIR: './custom' }).directory, resolve('custom'));

  await writeFile(join(previous, '.env'), 'STUDIO_DATA_DIR=./legacy-data\nOLD_SETTING=present\nPORT=4390\n');
  assert.equal(cliSettings(app, {}).directory, join(previous, 'legacy-data'));
  assert.equal(cliSettings(app, { PORT: '9000' }).env.PORT, '9000');
  await writeFile(join(recent, '.env'), 'STUDIO_DATA_DIR=./custom\nPORT=4392\n');
  assert.equal(cliSettings(app, {}).directory, join(recent, 'custom'));
  assert.equal(cliSettings(app, {}).env.PORT, '4392');
  await writeFile(join(app, '.env'), 'PORT=4391\n');
  const selected = cliSettings(app, {});
  assert.equal(selected.env.PORT, '4391');
  assert.equal(selected.env.OLD_SETTING, undefined);
  assert.equal(selected.directory, newData);
});
