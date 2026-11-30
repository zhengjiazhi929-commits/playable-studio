import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Repository, problem } from '../../storage/database.mjs';
import { Harness } from '../../core/orchestrator.mjs';
import { auditScene } from '../../review/scene-review.mjs';
import { planScene, replaceAppearance } from '../../capabilities/tools/scene/tools.mjs';
import { checkCandidate, matchAsset } from '../../agents/planning/decide-reuse.mjs';
import { parseSpec, validateSpec, sceneItemsFor } from '../../agents/planning/parse-spec.mjs';

const asset = { id: 'oven', name: '烤箱', kind: 'oven', parts: ['body', 'door'], description: '烤箱' };
const card = {
  ...asset,
  id: 'kitchen-oven',
  version: 2,
  url: '/files/oven',
  exact: true,
  score: 0.95,
  source: 'upload',
  styleVersion: 'kitchen-v2',
};
const project = { mode: 'connected', styleVersion: 'kitchen-v2' };
const search = (cards) => ({ find: async () => ({ assets: cards, method: 'test' }) });

test('解析只给对应模型记录明确约束，叠放需要指明双方', async () => {
  const spec = await parseSpec(
    '一张红色柜台和两台蓝色烤箱，禁用紫色，用于烘焙。烤箱放在柜台上。',
    'local',
    {},
  );
  const oven = spec.assets.find((a) => a.kind === 'oven'),
    counter = spec.assets.find((a) => a.kind === 'counter');
  assert.equal(oven.instances, 2);
  assert.deepEqual(oven.requirements.colors, ['blue']);
  assert.deepEqual(oven.requirements.excludedColors, ['purple']);
  assert.deepEqual(oven.requirements.uses, ['烘焙']);
  assert.deepEqual(counter.requirements.colors, ['red']);
  assert.deepEqual(spec.overlapPairs, [['counter', 'oven']]);
  const ovenItem = spec.sceneItems.find((item) => item.assetKey === 'oven');
  assert.equal(ovenItem.instances, 2);
  assert.deepEqual(ovenItem.instanceIds, ['oven--1', 'oven--2']);
  assert.ok(ovenItem.layoutNotes.includes('烤箱放在柜台上'));
  assert.ok(ovenItem.acceptance.some((line) => line.includes('2 个实例')));
  assert.deepEqual(sceneItemsFor(spec), spec.sceneItems);
  assert.throws(
    () => sceneItemsFor({ ...spec, sceneItems: [{ assetKey: 'missing' }] }),
    (e) => e.status === 422,
  );
  assert.deepEqual((await parseSpec('柜台旁放一台烤箱，禁止叠放。', 'local', {})).overlapPairs, []);
  assert.throws(
    () => validateSpec({ ...spec, overlapPairs: [['oven', 'other']] }),
    (e) => e.status === 422,
  );
  const drawers = await parseSpec('一个带独立抽屉的柜台。', 'local', {});
  assert.ok(drawers.assets[0].parts.includes('drawer'));
});

test('硬约束在语义候选复用及人工确认前执行', async () => {
  const request = { ...asset, requirements: { colors: ['蓝色'], excludedColors: ['紫色'], uses: ['烘焙'] } };
  const right = { ...card, description: '蓝色烤箱，仅用于烘焙' };
  for (const candidate of [
    { ...right, description: '红色烤箱，用于烘焙' },
    { ...right, description: '蓝色紫色烤箱，用于烘焙' },
    { ...right, description: '蓝色烤箱，禁止用于烘焙' },
    { ...right, description: '蓝色展示烤箱，仅用于陈列' },
    { ...right, parts: ['body'] },
  ])
    assert.equal(checkCandidate(request, candidate, project).compatible, false, candidate.description);
  assert.deepEqual(checkCandidate(request, right, project), { compatible: true, conflicts: [], unknown: [] });
  const unclear = checkCandidate(request, { ...card, description: '烤箱' }, project);
  assert.ok(unclear.compatible && unclear.unknown.length);
  let seen;
  const lookup = {
    find: async (query, opts) => {
      seen = { query, opts };
      return { assets: [right], method: 'test' };
    },
  };
  const fresh = await matchAsset(request, project, lookup, {}, async () => ({
    decision: 'new',
    reason: '策划需要定制款',
  }));
  assert.equal(fresh.status, 'new');
  assert.equal(seen.opts.name, '烤箱');
  for (const word of ['blue', 'purple', '烘焙', 'door', 'kitchen-v2'])
    assert.ok(seen.query.includes(word), word);
  const legacy = await matchAsset(
    asset,
    project,
    search([{ ...card, source: 'generated' }]),
    {},
    async () => ({ decision: 'reuse', id: card.id }),
  );
  assert.equal(legacy.status, 'review');
  const required = await parseSpec('需要新做一台烤箱。', 'local', {});
  assert.equal(
    (await matchAsset(required.assets[0], project, { find: () => assert.fail('强制新做不应调用检索') }, {}))
      .status,
    'new',
  );
});

async function harnessFor(t, find) {
  const dir = await mkdtemp(join(tmpdir(), 'art-planning-'));
  const repo = new Repository(dir);
  const h = new Harness(repo, {}, { search: { find: (...args) => find(repo, ...args) } });
  h.seed();
  t.after(async () => {
    await h.settle();
    repo.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { h, repo };
}
async function waitFor(h, id, predicate) {
  for (let i = 0; i < 200; i++) {
    const p = h.repo.get(id);
    if (predicate(p)) return p;
    await sleep(10);
  }
  assert.fail(
    '任务未达到预期状态 ' + JSON.stringify(h.repo.get(id).tasks.map((t) => [t.key, t.status, t.error])),
  );
}
const get = (p, key) => p.tasks.find((t) => t.key === key);

test('单个模型等待人工选择或检索失败时，其余模型和占位场景继续执行', async (t) => {
  let fail = true;
  const { h, repo } = await harnessFor(t, async (repo, query, { name }) => {
    if (name === '苹果' && fail) throw problem(503, '暂时无法检索苹果');
    const cards =
      name === '柜台'
        ? [{ ...repo.cards().find((c) => c.id === 'sample-counter'), exact: false, score: 0.7 }]
        : [];
    return { method: 'test', assets: cards };
  });
  const { id } = h.create({ title: '独立派工', brief: '一张柜台，一台烤箱，一个苹果。' });
  h.start(id);
  let p = await waitFor(h, id, (p) => p.status === 'attention');
  assert.equal(get(p, 'layout').status, 'done');
  assert.deepEqual(get(p, 'layout').deps, ['parse']);
  assert.equal(get(p, 'match:counter').status, 'blocked');
  assert.equal(get(p, 'match:apple').status, 'blocked');
  assert.equal(get(p, 'review:oven').status, 'blocked');
  assert.equal(get(p, 'check').status, 'queued');
  assert.deepEqual(get(p, 'place:oven').deps, ['layout', 'review:oven']);
  assert.throws(
    () => h.retry(id, 'match:counter'),
    (e) => e.status === 409,
  );
  fail = false;
  h.retry(id, 'match');
  p = await waitFor(h, id, (p) => get(p, 'review:apple')?.status === 'blocked');
  assert.equal(get(p, 'match:counter').status, 'blocked');
  h.resolve(id, { assetKey: 'counter', assetId: 'sample-counter', version: 1 });
  p = await waitFor(h, id, (p) => get(p, 'place:counter').status === 'done');
  assert.ok(p.scene.objects.find((o) => o.assetKey === 'counter').modelUrl);
  assert.equal(repo.get(id).spec.assets.find((a) => a.id === 'oven').modelCandidate.status, 'pending');
  assert.throws(
    () => h.retry(id, 'review:oven'),
    (e) => e.status === 409,
  );
});

test('恢复全局匹配旧任务时保留人工候选，立即开放其他分支', async (t) => {
  const { h, repo } = await harnessFor(t, async () => ({ assets: [], method: 'test' }));
  const spec = await parseSpec('一张柜台，一台烤箱。', 'local', {});
  spec.assets.find((a) => a.id === 'counter').match = {
    status: 'review',
    candidates: [{ id: 'sample-counter', version: 1 }],
  };
  spec.assets.find((a) => a.id === 'oven').match = { status: 'new' };
  const { id } = h.create({ title: '历史项目', brief: '一张柜台，一台烤箱。' });
  repo.change(id, (p) =>
    Object.assign(p, {
      status: 'attention',
      spec,
      tasks: [
        { key: 'parse', op: 'parse', role: 'main', deps: [], status: 'done' },
        { key: 'match', op: 'match', role: 'main', deps: ['parse'], status: 'blocked' },
      ],
    }),
  );
  h.recover();
  let p = await waitFor(h, id, (p) => get(p, 'review:oven')?.status === 'blocked');
  assert.equal(get(p, 'match'), undefined);
  assert.equal(get(p, 'layout').status, 'done');
  assert.throws(
    () => h.retry(id, 'match'),
    (e) => e.status === 409,
  );
  h.resolve(id, { assetKey: 'counter', assetId: 'sample-counter', version: 1 });
  p = await waitFor(h, id, (p) => get(p, 'place:counter').status === 'done');
  assert.equal(p.spec.assets.find((a) => a.id === 'counter').match.manual, true);
});

test('未交付旧项目不能继承另一项目自动发表的模型；人工确认与已交付历史保留', async (t) => {
  const { h, repo } = await harnessFor(t, async (repo) => ({
    assets: [{ ...repo.cards().find((c) => c.id === 'previous-project-counter'), exact: true, score: 1 }],
    method: 'test',
  }));
  const source = repo.cards().find((c) => c.id === 'sample-counter');
  const card = repo.putCard({ ...source, id: 'previous-project-counter', source: 'generated' });
  async function legacy(status, manual) {
    const { id } = h.create({ title: '历史复用', brief: '柜台' });
    const spec = await parseSpec('柜台', 'local', {});
    spec.assets[0].match = { status: 'reuse', id: card.id, version: card.version, url: card.url, manual };
    const graybox = planScene(spec);
    const scene = replaceAppearance(
      graybox,
      'counter',
      { modelUrl: card.url, assetVersion: card.id + '@1' },
      graybox.version,
    );
    return repo.change(id, (p) =>
      Object.assign(p, {
        status,
        spec,
        scene,
        witness: { version: scene.version, url: 'old' },
        reviewedVersion: status === 'complete' ? scene.version : null,
        tasks: [
          { key: 'parse', op: 'parse', role: 'main', deps: [], status: 'done' },
          { key: 'match', op: 'match', role: 'main', deps: ['parse'], status: 'done' },
          { key: 'layout', op: 'layout', role: 'scene', deps: ['match'], status: 'done' },
          {
            key: 'place:counter',
            op: 'place',
            role: 'scene',
            assetKey: 'counter',
            deps: ['layout'],
            status: 'done',
          },
          { key: 'check', op: 'check', role: 'scene', deps: ['place:counter'], status: 'done' },
        ],
      }),
    );
  }
  const stale = await legacy('review', false),
    manual = await legacy('review', true),
    delivered = await legacy('complete', false);
  assert.throws(
    () => auditScene(stale, repo),
    (e) => e.status === 422,
  );
  assert.equal(auditScene(manual, repo).objects.length, 1);
  repo.archiveLegacyApprovals();
  assert.equal(auditScene(delivered, repo).objects.length, 1);
  h.recover();
  let p = await waitFor(h, stale.id, (p) => p.status === 'attention');
  assert.equal(p.spec.assets[0].match.status, 'review');
  assert.equal(p.scene.objects[0].modelUrl, null);
  assert.equal(get(p, 'check').status, 'queued');
  assert.equal(p.witness, null);
  h.recover();
  assert.equal(repo.get(stale.id).scene.version, p.scene.version);
  assert.equal(repo.get(manual.id).spec.assets[0].match.manual, true);
  assert.deepEqual(repo.get(delivered.id), delivered);
  h.resolve(stale.id, { assetKey: 'counter', assetId: card.id, version: card.version });
  p = await waitFor(h, stale.id, (p) => p.status === 'review');
  assert.equal(auditScene(p, repo).objects[0].assetVersion, card.id + '@1');
});
