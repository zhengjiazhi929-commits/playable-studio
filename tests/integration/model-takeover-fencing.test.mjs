import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from '../../core/orchestrator.mjs';
import { addArtifact, getTask, task } from '../../core/task-state.mjs';
import { Repository } from '../../storage/database.mjs';
import { expand } from '../../workflows/production.mjs';
import { makeModel, makeReference } from '../../capabilities/tools/model-production/tools.mjs';

// A submitted model job is being polled when the artist takes over. This
// provider deliberately ignores AbortSignal, like a vendor already rendering.
async function pollingAsset(t, { withApple = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'takeover-fencing-'));
  const repo = new Repository(directory);
  const delayed = Promise.withResolvers(), polls = [], submissions = [];
  const provider = {
    async poll(id) {
      polls.push(id);
      return polls.length === 1 ? delayed.promise : { id, status: 'waiting' };
    },
    async submit(request) {
      submissions.push(request);
      if (request.asset.id === 'apple') {
        const file = request.stage === 'concept' ? image
          : { bytes: makeModel(request.asset), mime: 'model/gltf-binary' };
        return { id: 'apple-' + request.stage, status: 'done', files: [file] };
      }
      return { id: 'replacement-job', status: 'waiting' };
    },
  };
  const harness = new Harness(repo, {}, { provider, pollMs: 60000 });
  t.after(async () => {
    delayed.resolve({ id: 'old-job', status: 'waiting' });
    await harness.settle();
    repo.close();
    await rm(directory, { recursive: true, force: true });
  });
  const image = makeReference();
  const { id } = harness.create({ title: '测试厨房', brief: '烤箱' });
  const asset = { id: 'oven', name: '烤箱', kind: 'oven', parts: ['body', 'door'], match: { status: 'new' } };
  repo.change(id, p => {
    p.mode = 'connected';
    p.status = 'running';
    p.spec.assets = [asset];
    if (withApple) p.spec.assets.push({
      id: 'apple', name: '苹果', kind: 'apple', parts: ['body'], match: { status: 'new' },
    });
    p.tasks = [task('parse')];
    expand(p);
    for (const key of ['parse', 'layout', 'match:oven', 'brief:oven', 'concept:oven'])
      getTask(p, key).status = 'done';
    addArtifact(p, getTask(p, 'brief:oven'), 'brief',
      repo.saveFile(Buffer.from('{"description":"独立炉门"}'), 'application/json'), '美术描述');
    addArtifact(p, getTask(p, 'concept:oven'), 'concept', repo.saveFile(image.bytes, image.mime), '概念图');
    if (withApple) {
      const brief = getTask(p, 'brief:apple');
      brief.status = 'done';
      addArtifact(p, brief, 'brief', repo.saveFile(Buffer.from('{"description":"苹果"}'), 'application/json'), '美术描述');
    }
    Object.assign(getTask(p, 'model:oven'), {
      remote: { id: 'old-job' }, requestKey: 'old-submission-key', status: 'waiting',
    });
  });
  const key = id + '/model:oven';
  harness.pump();
  const oldRun = harness.active.get(key).promise;
  assert.deepEqual(polls, ['old-job']);
  const control = (action, expectedRevision, rest = {}) =>
    harness.takeOverModel(id, { assetKey: asset.id, action, expectedRevision, ...rest });
  control('pause', 0);
  return { repo, harness, id, key, delayed, oldRun, polls, submissions, control, image };
}

for (const outcome of ['done', 'provider failure', 'rejected request']) {
  test('late model callback is fenced after manual adoption: ' + outcome, async t => {
    const f = await pollingAsset(t);
    const base = f.repo.get(f.id).artifacts.at(-1);
    f.control('adopt', 1, {
      stage: 'concept', baseArtifactId: base.id,
      image: { dataUrl: 'data:image/png;base64,' + f.image.bytes.toString('base64') },
    });
    f.harness.pump();
    await f.harness.active.get(f.key).promise;
    const current = f.repo.get(f.id);
    const replacement = getTask(current, 'model:oven');
    assert.equal(replacement.remote.id, 'replacement-job');
    assert.notEqual(replacement.requestKey, 'old-submission-key');
    assert.equal(current.artifacts.at(-1).source, 'manual');
    if (outcome === 'rejected request') f.delayed.reject(Error('obsolete network failure'));
    else f.delayed.resolve({
      id: 'old-job', status: outcome === 'done' ? 'done' : 'failed',
      files: [{ bytes: makeModel({ name: '烤箱', parts: ['body', 'door'] }), mime: 'model/gltf-binary' }],
    });
    await f.oldRun;
    assert.deepEqual(f.repo.get(f.id), current, 'late result must not change even the project timestamp');
  });
}

test('resuming without edits polls the original provider job instead of submitting another', async t => {
  const f = await pollingAsset(t);
  f.control('resume', 1);
  f.harness.pump();
  await f.harness.active.get(f.key).promise;
  assert.deepEqual(f.polls, ['old-job', 'old-job']);
  assert.deepEqual(f.submissions, []);
  assert.equal(getTask(f.repo.get(f.id), 'model:oven').requestKey, 'old-submission-key');
});

test('暂停烤箱的在途请求释放执行槽，同项目的苹果独立生成并进入美术审核', async t => {
  const f = await pollingAsset(t, { withApple: true });
  assert.ok(f.harness.draining.has(f.oldRun));
  for (let i = 0; i < 5; i++) {
    f.harness.pump();
    assert.equal(f.harness.active.has(f.key), false);
    if (!f.harness.active.size) break;
    await Promise.all([...f.harness.active.values()].map(run => run.promise));
  }
  const p = f.repo.get(f.id);
  assert.equal(p.spec.assets.find(a => a.id === 'oven').productionPaused, true);
  assert.equal(getTask(p, 'model:oven').status, 'queued');
  assert.deepEqual(f.polls, ['old-job']);
  assert.deepEqual(f.submissions.map(r => [r.asset.id, r.stage]), [['apple', 'concept'], ['apple', 'model']]);
  assert.equal(p.spec.assets.find(a => a.id === 'apple').modelCandidate.status, 'pending');
  assert.equal(getTask(p, 'review:apple').status, 'blocked');
  assert.equal(getTask(p, 'check').status, 'queued');
  assert.ok(f.harness.draining.has(f.oldRun), '苹果进入审核时，已暂停的供应商请求仍未返回');
});
