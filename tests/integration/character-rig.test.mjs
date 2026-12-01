import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { createStudio } from '../../apps/api/server.mjs';
import { makeModel } from '../../capabilities/tools/model-production/tools.mjs';
import { addArtifact, getTask, task } from '../../core/task-state.mjs';
import { expand } from '../../workflows/production.mjs';
import { requireRig } from '../../review/character-rig.mjs';

const row = { id: 'cashier', kind: 'character', name: '售卖员', parts: ['body'], instances: 1, match: { status: 'new' } };
async function model(bound = false) {
  const bytes = makeModel(row);
  if (!bound) return bytes;
  const io = new NodeIO(), doc = await io.readBinary(bytes), root = doc.getRoot();
  const hip = doc.createNode('Hips'), elbow = doc.createNode('Elbow').setTranslation([0,1,0]);
  hip.addChild(elbow);
  root.listScenes()[0].addChild(hip);
  const skin = doc.createSkin().addJoint(hip).addJoint(elbow);
  const buffer = root.listBuffers()[0];
  for (const node of root.listNodes().filter(node => node.getMesh())) {
    node.setSkin(skin);
    for (const part of node.getMesh().listPrimitives()) {
      const count = part.getAttribute('POSITION').getCount();
      const indices = new Uint16Array(count * 4), weights = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) { indices[i * 4] = i % 2; weights[i * 4] = 1; }
      part.setAttribute('JOINTS_0', doc.createAccessor().setType('VEC4').setArray(indices).setBuffer(buffer));
      part.setAttribute('WEIGHTS_0', doc.createAccessor().setType('VEC4').setArray(weights).setBuffer(buffer));
    }
  }
  return Buffer.from(await io.writeBinary(doc));
}

async function api(t) {
  const directory = await mkdtemp(join(tmpdir(), 'character-rig-'));
  const app = createStudio({ directory, env: { BLENDER_EXECUTABLE: join(directory, 'no-blender') } });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const { id } = app.harness.create({ title: '角色测试', brief: '一家汉堡店' });
  app.repo.change(id, p => {
    p.spec = { revision: 1, assets: [structuredClone(row), { ...row, id: 'tile', name: '招聘售卖员地贴', kind: 'prop' }] };
    p.plannedAt = new Date().toISOString();
  });
  const endpoint = 'http://127.0.0.1:' + app.server.address().port + '/api/projects/' + id + '/character-rig/';
  async function call(key, input) {
    const r = await fetch(endpoint + key, input && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
    const body = await r.json();
    return { status: r.status, body };
  }
  function update(action, view, bytes) {
    return call('cashier', { action, baseUrl: view.source?.url ?? null, expectedRevision: view.revision,
      ...(bytes && { file: { name: '员工.glb', dataUrl: 'data:model/gltf-binary;base64,' + bytes.toString('base64') } }) });
  }
  return { ...app, id, call, update };
}

test('draft role GLBs can be inspected, corrected and explicitly selected; uploads preserve the original and never start production', async t => {
  const { id, repo, call, update } = await api(t);
  assert.equal((await call('tile')).status, 422);
  const start = (await call('cashier')).body;
  assert.equal(start.source, null);
  assert.equal((await update('inspect', start)).status, 409);
  const staticFile = await model();
  const loose = await update('upload', start, staticFile);
  assert.equal(loose.status, 200);
  assert.equal(loose.body.report.status, 'unbound');
  assert.equal(loose.body.canAdopt, false);
  assert.equal((await update('adopt', loose.body)).status, 409);
  assert.equal((await update('upload', start, staticFile)).status, 409);
  const fixed = await update('upload', loose.body, await model(true));
  assert.equal(fixed.status, 200);
  assert.equal(fixed.body.history.length, 2);
  assert.equal(fixed.body.report.status, 'bound');
  assert.equal(fixed.body.adopted, false);
  assert.equal(repo.get(id).spec.assets[0].output, undefined);
  const missing = await update('blender', fixed.body);
  assert.equal(missing.body.blender.status, 'unavailable');
  assert.equal((await update('upload', missing.body, await model(true))).body.history.length, 2);
  const chosen = await update('adopt', missing.body);
  assert.equal(chosen.status, 200);
  assert.equal(chosen.body.adopted, true);
  assert.equal(chosen.body.canAdopt, false);
  assert.equal(chosen.body.source.version, 2);
  assert.equal(chosen.body.source.catalogVersion, 1);
  const p = repo.get(id);
  assert.equal(p.status, 'draft');
  assert.equal(p.spec.assets[0].match.url, fixed.body.source.url);
  assert.equal(p.spec.assets[0].match.manual, true);
  assert.deepEqual(repo.file(loose.body.source.url).bytes, staticFile);
  p.tasks = [task('parse')];
  expand(p);
  assert.deepEqual(getTask(p, 'place:cashier').deps, ['layout','match:cashier']);
  assert.equal(getTask(p, 'model:cashier'), undefined);
});

test('generated and reused sources are fenced to their current file, and a failed rig cannot advance through normal model review', async t => {
  const { id, repo, call, update, harness } = await api(t);
  const original = repo.saveFile(await model(), 'model/gltf-binary');
  const replacement = repo.saveFile(await model(true), 'model/gltf-binary');
  repo.change(id, p => { p.spec.assets[0].match = { status: 'reuse', url: original, id: 'company-cashier', version: 4 }; });
  const reused = (await call('cashier')).body;
  assert.equal(reused.source.version, 4);
  const checked = await update('inspect', reused);
  assert.equal(checked.body.report.status, 'unbound');
  assert.throws(() => requireRig(repo.get(id), row, original), { status: 422 });
  const staged = (await update('upload', checked.body, repo.file(replacement).bytes)).body;
  assert.equal(staged.productionSource.url, original);
  repo.change(id, p => {
    p.spec.assets[0].match = { status: 'new' };
    p.tasks = [task('parse')];
    expand(p);
    addArtifact(p, getTask(p,'model:cashier'),'model', replacement, 'new generated role');
    p.spec.assets[0].modelCandidate = { version: 1, url: original, status:'pending' };
    p.tasks.find(t => t.key === 'review:cashier').status = 'blocked';
  });
  assert.throws(() => harness.reviewModel(id, {assetKey:'cashier', version:1, decision:'approve'}), {status:422});
  repo.change(id,p => { p.spec.assets[0].modelCandidate.url = replacement; });
  const current = (await call('cashier')).body;
  assert.equal(current.canAdopt, false);
  assert.equal(current.source.label, '待美术确认的模型');
  assert.equal((await update('adopt', staged)).status, 409);
});

test('the existing model review entry point inspects fixed catalog GLBs before adopting the exact upload', async t => {
  const { id, repo, harness, call } = await api(t);
  const unbound = repo.saveFile(await model(), 'model/gltf-binary');
  const corrected = repo.saveFile(await model(true), 'model/gltf-binary');
  for (const [name, url] of [['broken-cashier', unbound], ['fixed-cashier', corrected]])
    repo.putCard({ id: name, version: 1, source: 'upload', url, name: row.name, kind: row.kind, parts: row.parts });
  repo.change(id, p => {
    p.tasks = [task('parse')];
    expand(p);
    p.spec.assets[0].modelCandidate = { version:1, status:'pending', url:unbound };
    getTask(p,'review:cashier').status = 'blocked';
  });
  const submit = assetId => harness.reviewModel(id,{ assetKey:'cashier', version:1, decision:'adopt', assetId, assetVersion:1 });
  await assert.rejects(submit('broken-cashier'), { status: 422 });
  assert.equal(repo.get(id).spec.assets[0].modelCandidate.status,'pending');
  const selected = await submit('fixed-cashier');
  assert.equal(selected.spec.assets[0].output.url, corrected);
  assert.equal(selected.spec.assets[0].modelCandidate.status,'adopted');
  assert.equal((await call('cashier')).body.report.status, 'bound');
});

test('two successive adopted corrections retain the original library file and its inspection in visible history', async t => {
  const { id, repo, call, update } = await api(t);
  const original = repo.saveFile(await model(), 'model/gltf-binary');
  repo.change(id, p => { p.spec.assets[0].match = { status: 'reuse', id: 'staff-original', version: 4, url: original }; });
  const before = await update('inspect', (await call('cashier')).body);
  const firstBytes = await model(true);
  const edit1 = await update('upload', before.body, firstBytes);
  const adopt1 = await update('adopt', edit1.body);
  const io = new NodeIO(), doc = await io.readBinary(firstBytes);
  doc.getRoot().listNodes().find(node => node.getName() === 'Elbow').setName('手肘');
  const edit2 = await update('upload', adopt1.body, Buffer.from(await io.writeBinary(doc)));
  const adopt2 = await update('adopt', edit2.body);
  assert.equal(adopt2.status, 200);
  assert.equal(adopt2.body.source.url, edit2.body.source.url);
  assert.equal(adopt2.body.history[1].parentSource.url, edit1.body.source.url);
  assert.equal(adopt2.body.history[0].parentSource.url, original);
  assert.equal(adopt2.body.history[0].parentSource.report.status, 'unbound');
});
