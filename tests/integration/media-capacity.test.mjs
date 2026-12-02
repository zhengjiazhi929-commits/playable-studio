import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Harness } from '../../core/orchestrator.mjs';
import { Repository } from '../../storage/database.mjs';
import { makeReference } from '../../capabilities/tools/model-production/tools.mjs';
import { task, addArtifact } from '../../core/task-state.mjs';

async function until(check) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('超时：供应商任务状态没有更新');
}

async function fixture(t, env, provider) {
  const directory = await mkdtemp(join(tmpdir(), 'model-capacity-'));
  const repo = new Repository(directory);
  const open = () => {
    const h = new Harness(repo, env, { provider, pollMs: 20 });
    h.capacity.setLimit('~env-art', 1);
    return h;
  };
  let h = open();
  t.after(async () => {
    await h.settle();
    repo.close();
    await rm(directory, { recursive: true, force: true });
  });
  const project = (label, input) => {
    const { id } = h.create({ title: label, brief: label });
    repo.change(id, (p) => {
      p.mode = 'connected';
      p.status = 'running';
      if (input) p.references[0].url = repo.saveFile(input, 'image/png');
      const a = { id: label, name: label, parts: ['body'] };
      p.spec.assets = [a];
      p.tasks = [task('concept', [], a)];
      addArtifact(
        p,
        p.tasks[0],
        'brief',
        repo.saveFile(Buffer.from('{"description":"prop"}'), 'application/json'),
        label,
      );
    });
    return id;
  };
  return {
    repo,
    get h() {
      return h;
    },
    project,
    async restart() {
      await h.settle();
      h = open();
      h.recover();
    },
  };
}

test('one provider slot covers projects and restart; superseding an unfinished render frees it only after a terminal poll', async (t) => {
  const submits = [],
    polls = [],
    released = new Set();
  const provider = {
    async submit(req) {
      submits.push(req.asset.id);
      return { id: req.asset.id, status: 'waiting' };
    },
    async poll(id) {
      polls.push(id);
      return released.has(id) ? { id, status: 'done', files: [makeReference()] } : { id, status: 'waiting' };
    },
  };
  const f = await fixture(t, {}, provider);
  const old = f.project('first');
  f.h.pump();
  await until(() => f.repo.get(old).tasks[0].status === 'waiting');
  // Match an actual takeover: replace the superseded task and its remote ID.
  f.repo.change(old, (p) => {
    p.tasks = [];
    p.status = 'attention';
  });
  const second = f.project('second');
  f.h.pump();
  assert.deepEqual(submits, ['first']);
  await f.restart();
  await until(() => polls.includes('first'));
  assert.equal(f.repo.get(second).tasks[0].attempt, 0);
  assert.deepEqual(submits, ['first']);
  released.add('first');
  await until(() => submits.includes('second'));
  assert.deepEqual(submits, ['first', 'second']);
  assert.equal(f.repo.get(old).artifacts.length, 1);
  assert.equal(f.h.mediaJobs.pending.size, 1);
});

test('a draft view render resumes normally, then polling releases its slot when the asset is removed', async t => {
  let submits = 0, finished = false;
  const polls = [];
  const f = await fixture(t, {}, {
    async submit() { submits++; return {id: 'left-view', status: 'waiting'}; },
    async poll(id, options) {
      polls.push(options.statusOnly);
      return {id, status: finished ? 'done' : 'waiting', files: []};
    },
  });
  const id = f.project('oven');
  f.repo.change(id, p => {
    p.status = 'draft';
    const job = p.tasks[0], asset = p.spec.assets[0];
    addArtifact(p, job, 'concept', p.references[0].url, '主图');
    const base = p.artifacts.at(-1).id;
    asset.conceptViews = {baseArtifactId: base, revision: 1, status: 'editing', selected: []};
    asset.productionPaused = true;
    Object.assign(job, {key: 'view:unique', viewAngle: 'left', baseConceptId: base});
  });
  f.h.pump();
  await until(() => f.repo.get(id).tasks[0].status === 'waiting');
  await f.restart();
  await until(() => polls.includes(false));
  assert.equal(polls.includes(true), false, '有效的草稿任务由正常流程读取结果');
  f.repo.change(id, p => { p.spec.assets = []; });
  finished = true;
  f.h.pump();
  await until(() => f.h.mediaJobs.pending.size === 0);
  assert.equal(polls.at(-1), true, '被移除资产的旧任务仅查询终态以释放额度');
  assert.equal(submits, 1);
  assert.equal(f.repo.get(id).artifacts.some(a => a.kind === 'concept-view'), false);
});

test('bad input is rejected before submit and releases its slot and route; an accepted terminal job with invalid output keeps only its download identity', async (t) => {
  const requests = [];
  const url = 'http://127.0.0.1:1';
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    requests.push([String(address), options.method || 'GET']);
    return Response.json({ id: 'finished', status: 'done', files: [] });
  });
  const f = await fixture(t, { STUDIO_ART_URL: url, STUDIO_ART_KEY: 'test' });
  const invalid = f.project('bad-input', Buffer.from('broken'));
  f.h.pump();
  await until(() => f.repo.get(invalid).tasks[0].status === 'failed');
  const rejected = f.repo.get(invalid).tasks[0];
  assert.equal(rejected.requestKey, null);
  assert.equal(rejected.mediaRoute, undefined);
  assert.deepEqual(requests, []);
  assert.equal(f.h.mediaJobs.pending.size, 0);
  const good = f.project('good-input');
  f.h.pump();
  await until(() => f.repo.get(good).tasks[0].status === 'failed');
  assert.deepEqual(f.repo.get(good).tasks[0].remote, { id: 'finished', finished: true });
  assert.deepEqual(requests, [[url + '/jobs', 'POST']]);
  assert.equal(f.h.mediaJobs.pending.size, 0);
  await f.restart();
  f.h.retry(good, 'concept:good-input');
  await until(() => f.repo.get(good).tasks[0].status === 'failed');
  assert.deepEqual(requests, [
    [url + '/jobs', 'POST'],
    [url + '/jobs/finished', 'GET'],
  ]);
  assert.equal(f.h.mediaJobs.pending.size, 0);
});

test('a rate-limited submission can be corrected and retried; an acknowledged request with a malformed reply is never submitted again in the background', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    ++calls === 1 ? new Response('', { status: 429 }) : new Response('invalid gateway JSON'),
  );
  const f = await fixture(t, { STUDIO_ART_URL: 'http://127.0.0.1:1', STUDIO_ART_KEY: 'key' });
  const p = f.project('sample');
  f.h.pump();
  await until(() => f.repo.get(p).tasks[0].status === 'failed');
  assert.equal(f.h.mediaJobs.pending.size, 0);
  assert.equal(f.repo.get(p).tasks[0].requestKey, null);
  f.h.retry(p, 'concept:sample');
  await until(() => f.repo.get(p).tasks[0].status === 'failed');
  const key = f.repo.get(p).tasks[0].requestKey;
  assert.ok(key);
  f.repo.change(p, (project) => {
    project.tasks = [];
    project.status = 'attention';
  });
  const record = f.h.mediaJobs.pending.get(key);
  f.h.mediaJobs.store({ ...record, nextCheck: 0 }); // trigger an immediate reconciliation
  f.h.pump();
  await delay(25);
  assert.equal(calls, 2);
  assert.equal(f.h.mediaJobs.pending.size, 1);
});
