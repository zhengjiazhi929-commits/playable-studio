import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createStudio } from '../../apps/api/server.mjs';
import { getTask, task } from '../../core/task-state.mjs';
import { inspectBatch } from '../../workflows/scene-inspection.mjs';
import { floorReview } from '../../shared/scene-floor-issues.js';

test('美术可从缺少楼层的检查记录补录实际边界；不改动摆放、锁定、验收要求或资产', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'studio-scene-floor-'));
  const app = createStudio({ directory, env: {} });
  app.harness.kick = () => {};
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const original = app.harness.create({ title: 'Floor test', brief: '玩家从出生点前往出口。' });
  const start = 'start--1',
    end = 'end--1';
  const p = app.repo.change(original.id, (p) => {
    p.spec = {
      revision: 2,
      assets: [
        { id: 'start', name: '起点', instances: 1 },
        { id: 'end', name: '终点', instances: 1 },
      ],
      spatial: { phases: [], floors: [], rules: [{ type: 'route', fromId: start, toId: end }] },
    };
    p.tasks = [{ ...task('layout'), status: 'done' }, task('check', ['layout'])];
    p.scene = {
      version: 1,
      objects: [
        {
          id: start,
          assetKey: 'start',
          kind: 'character',
          x: -2,
          z: 0,
          rotation: 0,
          anchors: [],
          artistLocked: true,
        },
        {
          id: end,
          assetKey: 'end',
          kind: 'prop',
          x: 2,
          z: 0,
          rotation: 0,
          walkObstacle: false,
          anchors: [],
          locked: false,
        },
      ],
    };
    p.status = 'running';
    inspectBatch(p, app.repo, getTask(p, 'layout'), 'graybox');
  });
  assert(floorReview(p));
  const input = {
    version: 1,
    specRevision: 2,
    feedbackId: p.sceneRepair.feedbackId,
    requestId: 'my-floor',
    floors: [{ id: 'hall', y: 0, bounds: [-3, -2, 3, 2] }],
    floorByObjectId: { [end]: 'hall' },
  };
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const patch = (body) =>
    fetch(origin + '/api/projects/' + p.id + '/scene-floors', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  assert.equal((await fetch(origin + '/shared/scene-floor-issues.js')).status, 200);
  assert.equal((await fetch(origin + '/pages/scene-floors.js')).status, 200);
  assert.equal((await patch({ ...input, version: 0 })).status, 409);
  assert.equal((await patch({ ...input, specRevision: 7 })).status, 409);
  assert.equal((await patch({ ...input, rules: [] })).status, 422);
  assert.equal(
    (await patch({ ...input, floors: [{ id: 'hall', bounds: [4, 2, -2, 4], y: 0 }] })).status,
    422,
  );
  const reply = await patch(input);
  assert.equal(reply.status, 200);
  const result = await reply.json();
  assert.equal(result.spec.revision, 3);
  assert.equal(result.scene.version, 2);
  assert.equal(result.sceneInspection.ok, true);
  assert.deepEqual(result.spec.spatial.rules, p.spec.spatial.rules);
  assert.deepEqual(result.scene.objects[0], p.scene.objects[0]);
  assert.deepEqual(result.scene.objects[1], { ...p.scene.objects[1], placement: { floorId: 'hall' } });
  assert.equal(result.sceneFeedback.find((r) => r.id === input.feedbackId).status, 'applied');
  assert.equal(getTask(result, 'check').status, 'queued');
  assert.equal(floorReview(result), null);
  assert.equal((await (await patch(input)).json()).scene.version, 2);
  assert.equal((await patch({ ...input, floorByObjectId: {} })).status, 409);
  const later = app.repo.change(p.id, (p) => {
    const endSlot = p.scene.objects[1];
    endSlot.x = 8;
    endSlot.locked = true;
    p.scene.version++;
    inspectBatch(p, app.repo, getTask(p, 'layout'), 'graybox');
  });
  assert(floorReview(later));
  assert.equal(floorReview({ ...later, scene: { ...later.scene, version: later.scene.version + 1 } }), null);
  const second = {
    ...input,
    feedbackId: later.sceneRepair.feedbackId,
    requestId: 'second',
    version: later.scene.version,
    specRevision: later.spec.revision,
  };
  assert.equal((await patch(second)).status, 422);
  assert.equal(
    (
      await patch({
        ...second,
        floors: [...second.floors, { id: 'second-floor', y: 5, bounds: [-3, -2, 9, 2] }],
        floorByObjectId: { [end]: 'second-floor' },
      })
    ).status,
    409,
  );
  const enlarge = { ...second, floors: [{ id: 'hall', y: 0, bounds: [-3, -2, 9, 2] }] };
  const checked = await patch(enlarge);
  assert.equal(checked.status, 200);
  const enlarged = await checked.json();
  assert.equal(enlarged.sceneInspection.ok, true);
  assert.deepEqual(enlarged.scene.objects, later.scene.objects);
});
