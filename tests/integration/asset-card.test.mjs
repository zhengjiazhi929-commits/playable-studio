import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Repository } from '../../storage/database.mjs';
import { createStudio } from '../../apps/api/server.mjs';
import { makeModel } from '../../capabilities/tools/model-production/tools.mjs';
import { assetCardFor } from '../../workflows/asset-cards.mjs';

test('project-only model and catalog reuse share immutable measurements, annotations are scoped to model version and project slot', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'asset-card-'));
  const app = createStudio({ directory, env: {} });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const { repo, harness } = app;
  const { id } = harness.create({ title: '说明卡', brief: '汉堡机摆在柜台上' });
  const description = { id: 'oven', name: '汉堡机', kind: 'oven', parts: ['body'] };
  const url = repo.saveFile(makeModel(description), 'model/gltf-binary');
  const reused = { ...description, id: 'other', match: { id: 'catalog-item', version: 1, status: 'reuse', url } };
  repo.change(id, p => {
    p.spec = { revision: 1, assets: [{ ...description, modelCandidate: { status: 'pending', url, version: 1 } }, reused] };
  });
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/projects/' + id + '/asset-card/';
  const get = key => fetch(base + key).then(r => r.json());
  const patch = (body, revision = 0) => fetch(base + 'oven', { method: 'PATCH', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ modelUrl: url, version: 1, expectedRevision: revision, ...body }) });
  const original = await get('oven');
  assert.equal(original.version, 1);
  assert.equal(original.sizeSource, 'model');
  assert.equal(original.front, null);
  assert.equal(original.sampleCount, 3072);
  const pointsFile = repo.modelMeasurement(url);
  assert.ok(pointsFile);
  assert.deepEqual((await get('other')).obb, original.obb);
  assert.equal(repo.modelMeasurement(url), pointsFile);
  const updated = await (await patch({ front: [0.5,0,0], interaction: [0,0.6,0.3], targetSize: { axis: 'width', meters: 0.6 } })).json();
  assert.deepEqual(updated.front, [1,0,0]);
  assert.equal(updated.uniformScale * updated.dimensions[0], 0.6);
  assert.equal(updated.revision, 1);
  assert.equal((await get('other')).front, null);
  assert.equal((await patch({ interaction: [1,2,3] })).status, 409);
  assert.equal((await patch({ targetSize: { axis: 'height', meters: -4 } }, 1)).status, 422);
  const reset = await (await patch({ front: null, interaction: null, targetSize: null }, 1)).json();
  assert.equal(reset.front, null); assert.equal(reset.uniformScale, 1);
  const p = repo.get(id);
  const fitted = await assetCardFor(repo, p, reused, reused.match, { referenceSize: original.dimensions.map(v => v * 2) });
  assert.equal(fitted.sizeSource, 'placeholder'); assert.equal(fitted.uniformScale, 2);
  const specFit = await assetCardFor(repo, p, { ...reused, targetDimensions: original.dimensions.map(v => v / 2) },
    reused.match, { referenceSize: [3,3,3] });
  assert.equal(specFit.sizeSource, 'spec'); assert.equal(specFit.uniformScale, 0.5);
  repo.change(id, p => { p.spec.assets[0].modelCandidate.version++; });
  assert.equal((await patch({ targetSize: null }, 2)).status, 409);
  assert.equal((await get('oven')).revision, 0);
});

test('duplicate scene slots and editor intents share one sample blob across database reads, API views and a restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'asset-card-storage-'));
  const app = createStudio({ directory, env: {} });
  const { repo, harness } = app;
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const { id } = harness.create({ title: '共享模型', brief: '两台汉堡机' });
  const asset = { id: 'oven', name: '汉堡机', kind: 'oven', parts: ['body'] };
  const url = repo.saveFile(makeModel(asset), 'model/gltf-binary');
  const card = await assetCardFor(repo, repo.get(id), asset, { url, version: 1 });
  repo.change(id, project => {
    project.scene = { version: 1, objects: ['a','b'].map(id => ({ id, assetCard: card })) };
    project.pendingSceneEdit = { expected: project.scene };
  });
  const raw = () => repo.db.prepare('SELECT state FROM projects WHERE id=?').get(id).state;
  const checkCompact = project => {
    const cards = [...project.scene.objects, ...project.pendingSceneEdit.expected.objects].map(row => row.assetCard);
    assert.ok(cards.every(c => c.geometryUrl === card.geometryUrl && !Object.hasOwn(c, 'points')));
  };
  checkCompact(JSON.parse(raw()));
  assert.ok(raw().length < JSON.stringify(card.points).length / 5);
  checkCompact(await fetch('http://127.0.0.1:' + app.server.address().port + '/api/projects/' + id).then(r => r.json()));
  repo.change(id, project => {
    const [a,b] = project.scene.objects;
    assert.equal(a.assetCard.points.length, 3072);
    assert.equal(a.assetCard.points, b.assetCard.points);
    assert.equal(a.assetCard.points, project.pendingSceneEdit.expected.objects[0].assetCard.points);
    a.assetCard.front = [1,0,0];
  });
  const reopened = new Repository(directory);
  try {
    const [a,b] = reopened.get(id).scene.objects;
    assert.deepEqual(a.assetCard.points[123], card.points[123]);
    assert.equal(a.assetCard.points, b.assetCard.points);
    assert.equal(b.assetCard.front, null);
  } finally { reopened.close(); }

  // Previously persisted inline samples without a geometry reference are readable and compact on the next save.
  const legacy = JSON.parse(raw());
  const oldCard = legacy.scene.objects[0].assetCard;
  delete oldCard.geometryUrl;
  delete oldCard.modelUrl;
  oldCard.points = [[1, 2, 3]];
  repo.db.prepare('UPDATE projects SET state=? WHERE id=?').run(JSON.stringify(legacy), id);
  repo.change(id, project => { assert.deepEqual(project.scene.objects[0].assetCard.points, [[1,2,3]]); });
  assert.ok(!Object.hasOwn(JSON.parse(raw()).scene.objects[0].assetCard, 'points'));
  assert.deepEqual(repo.get(id).scene.objects[0].assetCard.points, [[1,2,3]]);
});
