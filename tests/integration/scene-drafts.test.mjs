import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudio } from '../../apps/api/server.mjs';
import { makeModel } from '../../capabilities/tools/model-production/tools.mjs';

test('本地灰盒多阶段草稿可回读、重试和修订，并独立于真实场景与生产任务', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'scene-draft-'));
  const app = createStudio({ directory, env: {} });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const initial = app.harness.create({ title: '餐厅', brief: '建造餐台，解锁新餐区。' });
  const projectUrl = origin + '/api/projects/' + initial.id;
  const post = draft => fetch(projectUrl + '/scene-drafts', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft),
  });
  const bytes = makeModel({ id: 'counter', kind: 'counter', parts: ['body'] });
  const file = { dataUrl: 'data:model/gltf-binary;base64,' + bytes.toString('base64') };
  const draft = { baseVersion: 0, camera: { position: [2, 4, 3], target: [0, 1, 0], fov: 40 },
    stages: [{ id: 'opening', label: '开场一层', file }, { id: 'expanded', label: '解锁二层', file }] };
  assert.equal((await post(draft)).status, 409);
  const planned = app.repo.change(initial.id, p => { p.plannedAt = new Date().toISOString(); });
  const [first, replay] = await Promise.all([post(draft), post(draft)]);
  assert.equal(first.status, 200);
  assert.equal(replay.status, 200);
  const project = await first.json();
  assert.deepEqual(await replay.json(), project);
  assert.deepEqual(await (await fetch(projectUrl)).json(), project);
  assert.deepEqual(project.tasks, planned.tasks);
  assert.deepEqual(project.sceneFeedback, planned.sceneFeedback);
  assert.deepEqual(project.spec, planned.spec);
  assert.equal(project.scene, null);
  assert.equal(project.engineManaged, planned.engineManaged);
  assert.equal(project.engineReceipt, planned.engineReceipt);
  assert.equal(project.sceneDrafts.length, 1);
  const saved = project.sceneDrafts[0];
  assert.equal(saved.version, 1);
  assert.deepEqual(saved.camera, draft.camera);
  assert.deepEqual(saved.stages.map(s => s.label), ['开场一层', '解锁二层']);
  const model = await fetch(origin + saved.stages[0].url);
  assert.equal(model.headers.get('content-type'), 'model/gltf-binary');
  assert.deepEqual(Buffer.from(await model.arrayBuffer()), bytes);
  const revised = { ...draft, camera: { ...draft.camera, fov: 52 } };
  assert.equal((await post(revised)).status, 409);
  assert.equal((await post({ ...draft, stages: [draft.stages[0], draft.stages[0]] })).status, 422);
  assert.equal((await post({ ...draft, camera: { ...draft.camera, position: draft.camera.target } })).status, 422);
  assert.equal((await post({ ...draft, stages: [{ ...draft.stages[0], file: { dataUrl: 'data:;base64,WWVi' } }] })).status, 422);
  assert.deepEqual(await (await fetch(projectUrl)).json(), project);
  const updated = await post({ ...revised, baseVersion: 1 });
  assert.equal(updated.status, 200);
  const second = await updated.json();
  assert.equal(second.sceneDrafts.at(-1).version, 2);
  assert.deepEqual(second.sceneDrafts[0], saved);
  app.repo.change(initial.id, p => { p.status = 'running'; });
  assert.equal((await post({ ...draft, baseVersion: 2 })).status, 409);
});
