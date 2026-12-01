import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Repository } from '../../storage/database.mjs';
import { Harness } from '../../core/orchestrator.mjs';
import { matchAsset } from '../../agents/planning/decide-reuse.mjs';
import { revisionStart } from '../../review/model-review.mjs';
import { makeModel } from '../../capabilities/tools/model-production/tools.mjs';

async function workflow(t) {
  const directory = await mkdtemp(join(tmpdir(), 'model-review-'));
  const search = { find: async () => ({ assets: [], method: 'test' }) };
  let repo, harness;
  function open() {
    repo = new Repository(directory);
    harness = new Harness(repo, {}, { search });
    harness.recover();
  }
  async function close() {
    await harness.settle();
    repo.close();
  }
  t.after(async () => {
    await close();
    await rm(directory, { recursive: true, force: true });
  });
  open();
  const p = harness.create({ title: '外观验收', brief: '需要一台烤箱，炉门独立。' });
  harness.start(p.id);
  async function until(predicate) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const state = repo.get(p.id);
      if (predicate(state)) return state;
      await delay(10);
    }
    assert.fail(
      '等待状态超时 ' + JSON.stringify(repo.get(p.id).tasks.map((t) => [t.key, t.status, t.error])),
    );
  }
  const pending = (version) =>
    until((p) =>
      p.spec.assets.some(
        (a) => a.modelCandidate?.version === version && a.modelCandidate.status === 'pending',
      ),
    );
  return {
    id: p.id,
    pending,
    until,
    get repo() {
      return repo;
    },
    get harness() {
      return harness;
    },
    restart: async () => {
      await close();
      open();
    },
    decide: (version, decision, body = {}) =>
      harness.reviewModel(p.id, { assetKey: 'oven', version, decision, ...body }),
  };
}
const conflict = { status: 409 };
const invalid = { status: 422 };

test('approval is bound to a checked immutable candidate; feedback cannot approve stale bytes after restart', async (t) => {
  const flow = await workflow(t);
  const first = await flow.pending(1);
  const a = first.spec.assets[0];
  assert.equal(first.scene.objects[0].modelUrl, null);
  assert.equal(flow.repo.cards().length, 0);
  assert.equal(JSON.parse(flow.repo.file(a.modelCandidate.validationUrl).bytes).ok, true);
  assert.throws(() => flow.decide(1, 'revise', { feedback: '   ' }), invalid);
  assert.throws(() => flow.harness.retry(flow.id, 'review:oven'), conflict);
  await flow.restart();
  assert.deepEqual((await flow.pending(1)).spec.assets[0].modelCandidate, a.modelCandidate);

  flow.decide(1, 'revise', { feedback: '将机身改成蓝色。' });
  assert.throws(() => flow.decide(1, 'approve'), conflict);
  const second = await flow.pending(2);
  const candidate = second.spec.assets[0].modelCandidate;
  assert.notEqual(candidate.url, a.modelCandidate.url);
  assert.notEqual(candidate.conceptUrl, a.modelCandidate.conceptUrl);
  assert.equal(second.scene.objects[0].modelUrl, null);
  assert.throws(() => flow.decide(1, 'approve'), conflict);
  flow.decide(2, 'approve');
  assert.throws(() => flow.decide(2, 'approve'), conflict);
  const approved = await flow.until((p) => p.status === 'review');
  assert.deepEqual(
    approved.spec.assets[0].modelReviewHistory.map((r) => [r.version, r.decision, r.url]),
    [
      [1, 'revise', a.modelCandidate.url],
      [2, 'approve', candidate.url],
    ],
  );
  assert.equal(approved.scene.objects[0].modelUrl, candidate.url);
  const [card] = flow.repo.cards();
  assert.deepEqual([card.version, card.approval.candidateVersion], [2, 2]);
  assert.equal(card.approval.featureEvidence, 'unverified-after-revision');
  assert.deepEqual(card.revisionNotes, ['将机身改成蓝色。']);
  assert.equal(card.requirements, undefined);
  const request = { ...a, name: '红色烤箱', description: '红色烤箱', requirements: { colors: ['红色'] } };
  const search = {
    find: async () => ({ assets: [{ ...card, name: '红色烤箱', exact: true, score: 1 }], method: 'test' }),
  };
  const matched = await matchAsset(
    request,
    { mode: 'connected', styleVersion: card.styleVersion },
    search,
    {},
    async () => ({ decision: 'reuse', id: card.id }),
  );
  assert.equal(matched.status, 'review');
});

test('manual adoption checks the actual uploaded GLB and accepts a corrected file in one step', async (t) => {
  const flow = await workflow(t);
  const p = await flow.pending(1);
  const a = p.spec.assets[0];
  const upload = (id, parts) =>
    flow.repo.putCard({
      id,
      version: 1,
      source: 'upload',
      name: id,
      kind: a.kind,
      parts: a.parts,
      url: flow.repo.saveFile(makeModel({ ...a, parts }), 'model/gltf-binary'),
    });
  const broken = upload('broken', ['body']);
  assert.throws(() => flow.decide(1, 'adopt', { assetId: broken.id, assetVersion: 1 }), invalid);
  assert.equal(flow.repo.get(flow.id).spec.assets[0].modelCandidate.status, 'pending');
  const handEdited = upload('hand-edited', a.parts);
  flow.decide(1, 'adopt', { assetId: handEdited.id, assetVersion: 1 });
  const res = await flow.until((p) => p.status === 'review');
  const chosen = res.spec.assets[0];
  assert.equal(chosen.modelCandidate.status, 'adopted');
  assert.equal(chosen.modelReviewHistory.length, 1);
  assert.ok(JSON.parse(flow.repo.file(chosen.modelReviewHistory[0].manualValidationUrl).bytes).ok);
  assert.equal(res.scene.objects[0].assetVersion, 'hand-edited@1');
  assert.ok(!flow.repo.cards().some((c) => c.id === flow.id + '-oven'));
});

test('recovery reopens the visual gate on legacy auto-published models before final art signoff', async (t) => {
  const flow = await workflow(t);
  const p = await flow.pending(1);
  const a = p.spec.assets[0];
  const card = { id: flow.id + '-oven', version: 1, source: 'fixture', url: a.modelCandidate.url };
  flow.repo.putCard(card);
  flow.repo.change(flow.id, (legacy) => {
    const a = legacy.spec.assets[0];
    delete a.modelCandidate;
    a.output = { id: card.id, version: card.version, url: card.url };
    legacy.status = 'review';
    legacy.scene = {
      ...legacy.scene,
      version: 4,
      objects: [{ ...legacy.scene.objects[0], x: 23, modelUrl: card.url, assetVersion: card.id + '@1' }],
    };
    legacy.witness = { version: 4, source: 'upload', url: p.spec.assets[0].modelCandidate.conceptUrl };
    legacy.tasks = legacy.tasks.filter((t) => t.op !== 'review');
    for (const task of legacy.tasks) {
      if (task.op === 'match') {
        task.key = 'match';
        task.assetKey = null;
      }
      task.status = 'done';
    }
  });
  await flow.restart();
  const recovered = await flow.pending(2);
  assert.equal(recovered.scene.objects[0].modelUrl, null);
  assert.equal(recovered.scene.objects[0].x, 23);
  assert.equal(recovered.witness, null);
  assert.ok(!recovered.spec.assets[0].output);
  flow.decide(2, 'approve');
  const approved = await flow.until((p) => p.status === 'review');
  assert.equal(approved.scene.objects[0].assetVersion, card.id + '@2');
  assert.equal(flow.repo.cards().find((c) => c.version === 1).approval, undefined);
});

test('artist can revise a whole concept or model, including a model with an articulated door', () => {
  const oven = { parts: ['body', 'door'] };
  assert.equal(revisionStart({ feedback: '请修正整机概念图' }, oven), 'concept');
  assert.equal(revisionStart({ feedback: '修正铰链转轴' }, oven), 'model');
  assert.equal(revisionStart({ feedback: '修正外观', fromStage: 'model' }, oven), 'model');
  assert.throws(() => revisionStart({ feedback: '修改', fromStage: 'segment' }, oven), invalid);
  assert.throws(() => revisionStart({ feedback: '修改', fromStage: 'import' }, oven), invalid);
});

test('pausing survives restart; a hand-edited art brief becomes the next input without disturbing the placed scene', async (t) => {
  const flow = await workflow(t);
  await flow.pending(1);
  flow.decide(1, 'approve');
  const original = await flow.until(p => p.status === 'review');
  const oldSlot = original.scene.objects[0];
  const id = original.spec.assets[0].id;
  const control = (action, expectedRevision, input = {}) =>
    flow.harness.takeOverModel(flow.id, { assetKey: id, expectedRevision, action, ...input });
  let p = await control('pause', original.spec.assets[0].productionRevision);
  await flow.restart();
  p = flow.repo.get(flow.id);
  assert.equal(p.spec.assets[0].productionPaused, true);
  assert.deepEqual(p.scene.objects[0], oldSlot);
  p = await control('resume', p.spec.assets[0].productionRevision);
  assert.equal(p.spec.assets[0].productionPaused, false);
  assert.equal(p.spec.assets[0].modelCandidate.version, 1);
  p = await control('pause', p.spec.assets[0].productionRevision);
  const originalBrief = p.artifacts.find(f => f.kind === 'brief' && f.assetKey === id);
  const description = '灰蓝搪瓷炉身，炉门独立转动，炉门加宽。';
  await control('adopt', p.spec.assets[0].productionRevision, {
    stage: 'brief', baseArtifactId: originalBrief.id, description,
  });
  const next = await flow.pending(2);
  const currentBrief = next.artifacts.find(f => f.kind === 'brief' && f.source === 'manual');
  assert.equal(JSON.parse(flow.repo.file(currentBrief.url).bytes).description, description);
  assert.equal(currentBrief.baseArtifactId, originalBrief.id);
  assert.deepEqual(next.scene.objects[0], oldSlot);
  await flow.decide(2, 'approve');
  const placed = await flow.until(p => p.status === 'review');
  assert.match(placed.scene.objects[0].assetVersion, /@2$/);
  assert.deepEqual(placed.scene.objects[0].anchors, oldSlot.anchors);
});
