import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStudio } from '../../apps/api/server.mjs';
import { makeReference, makeConcept, makeModel } from '../../capabilities/tools/model-production/tools.mjs';

const oven = { id: 'oven', kind: 'oven', name: '烤箱', parts: ['body', 'door'], instances: 1 };
const counter = { id: 'counter', kind: 'counter', name: '柜台', parts: ['body'], instances: 1 };
const ref = makeReference();
const concept = makeConcept(oven, ref);
const foil = makeModel({ ...oven, parts: ['body'] });
const repaired = makeModel(oven);
const fileRecord = (file) => ({
  mime: file.mime,
  base64: file.bytes.toString('base64'),
});
const dataURL = (f) => 'data:' + f.mime + ';base64,' + f.bytes.toString('base64');

async function listen(server) {
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}
async function until(check, description) {
  const deadline = Date.now() + 8000;
  let detail;
  while (Date.now() < deadline) {
    detail = await check();
    if (detail) return detail;
    await delay(12);
  }
  assert.fail('等待超时 ' + description);
}
function makeGateway({ repeatFailure, holdFirstModel, ovenDescription, sharedKey }) {
  const jobs = new Map(),
    submissions = [],
    chats = [],
    embeddingInputs = [],
    polls = [],
    unexpected = [];
  let allowConcept = false;
  const modelGate = Promise.withResolvers();
  async function handle(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    // A single configured supplier exposes both chat and async media at the same base address.
    if (req.url.startsWith('/shared/') && req.headers.authorization !== 'Bearer ' + sharedKey)
      throw Error('共享服务未使用所选供应商的凭证');
    const path = req.url.replace(/^\/shared\/chat\//, '/model/chat/').replace(/^\/shared\/jobs\b/, '/media/jobs');
    const reply = (data) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    if (path === '/model/embeddings') {
      embeddingInputs.push(input);
      return reply({
        data: input.input.map((text, index) => ({
          index,
          embedding: text.includes('烤箱') ? [1, 0] : [0, 1],
        })),
      });
    }
    if (path === '/model/chat/completions') {
      chats.push(input);
      const user = input.messages.at(-1).content;
      const payload = JSON.parse(Array.isArray(user) ? user[0].text : user);
      let output;
      if (typeof payload.brief === 'string')
        output = {
          assets: [{ ...oven, description: ovenDescription }, counter],
          summary: payload.brief,
          sceneNotes: ['保留烤箱前通道'],
          acceptance: ['烤箱门为独立模型'],
        };
      else if (payload.request && Array.isArray(payload.candidates)) {
        const card = payload.candidates.find((c) => c.name === payload.request.name);
        output = card
          ? { decision: 'reuse', id: card.id, reason: '候选柜台信息符合该项。' }
          : { decision: 'new', reason: '缺少候选。' };
      } else if (Array.isArray(payload.issues))
        output = { step: 'model', reason: '本次模型遗漏规格要求的独立炉门，请重新生成有独立炉门的 GLB。' };
      else if (payload.artistFeedback && Array.isArray(payload.evidence))
        output = { step: 'concept', reason: '概念图是珊瑚色，美术要求变更为蓝色。', evidence: ['brief', 'concept'] };
      else if (payload.asset && payload.styleVersion)
        output = { description: '圆角、珊瑚色搪瓷、烟灰玻璃、暖白色把手。主体与可动炉门分开。' };
      else if (Array.isArray(payload.assets))
        output = {
          placements: [
            { id: 'counter--1', direction: 'left', distance: 3 },
            { id: 'oven--1', direction: 'right', distance: 2 },
          ],
        };
      else throw Error('未知模型调用 ' + path);
      return reply({ choices: [{ message: { content: JSON.stringify(output) } }] });
    }
    if (path === '/media/jobs' && req.method === 'POST') {
      const key = req.headers['idempotency-key'];
      const existing = [...jobs.values()].find((j) => j.key === key);
      if (existing) throw Error('重复提交已知任务 ' + existing.id);
      const job = { id: 'job-' + (jobs.size + 1), stage: input.stage, key, request: input };
      jobs.set(job.id, job);
      submissions.push(job);
      return reply({ id: job.id, status: 'waiting' });
    }
    if (path.startsWith('/media/jobs/') && req.method === 'GET') {
      const id = decodeURIComponent(path.slice('/media/jobs/'.length)),
        job = jobs.get(id);
      if (!job) throw Error('未知远程任务 ' + id);
      polls.push(id);
      if (job.stage === 'concept' && !allowConcept) return reply({ id, status: 'waiting' });
      if (holdFirstModel && job === submissions.find(j => j.stage === 'model')) {
        await modelGate.promise;
        return reply({ id, status: 'failed', error: 'obsolete model' });
      }
      const models = submissions.filter((j) => j.stage === 'model');
      let files;
      if (job.stage === 'concept') files = [fileRecord(concept)];
      else if (job.stage === 'model')
        files = [
          fileRecord({
            bytes: repeatFailure || models[0] === job ? foil : repaired,
            mime: 'model/gltf-binary',
          }),
        ];
      else throw Error('未知媒体阶段 ' + job.stage);
      return reply({ id, status: 'done', files });
    }
    throw Error('未授权给测试的网关路径 ' + path);
  }
  const server = createServer((req, res) =>
    handle(req, res).catch((error) => {
      unexpected.push(error.message);
      res.writeHead(500);
      res.end('failed');
    }),
  );
  return {
    server,
    jobs,
    submissions,
    chats,
    embeddingInputs,
    polls,
    unexpected,
    releaseOldModel: modelGate.resolve,
    release: () => {
      allowConcept = true;
    },
  };
}

async function scenario(t, options) {
  const directory = await mkdtemp(join(tmpdir(), 'connected-art-test-'));
  const remote = makeGateway(options),
    url = await listen(remote.server);
  const env = {
    STUDIO_MODEL_SETTINGS_KEY_FILE: join(directory, 'test-machine.key'),
    STUDIO_MODEL_URL: url + '/model',
    STUDIO_MODEL_KEY: 'mock-model',
    STUDIO_MODEL: 'mock-primary',
    STUDIO_SCENE_MODEL: 'mock-scene',
    STUDIO_ART_URL: url + '/media',
    STUDIO_ART_KEY: 'mock-art',
    ...(options.maxInputImages && {STUDIO_3D_MAX_INPUT_IMAGES: String(options.maxInputImages)}),
    STUDIO_EMBEDDING_MODEL: 'mock-embed',
  };
  let studio, local;
  const open = async () => {
    studio = createStudio({ directory, env, pollMs: 8 });
    local = await listen(studio.server);
  };
  t.after(async () => {
    remote.releaseOldModel();
    if (studio) await studio.close();
    await new Promise((resolve) => {
      remote.server.close(resolve);
      remote.server.closeAllConnections();
    });
    await rm(directory, { recursive: true, force: true });
  });
  await open();
  async function api(path, method = 'GET', body, expectedStatus) {
    const r = await fetch(local + path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await r.json();
    if (expectedStatus) assert.equal(r.status, expectedStatus, JSON.stringify(data));
    else assert.ok(r.ok, method + ' ' + path + ' ' + r.status + ' ' + JSON.stringify(data));
    return data;
  }

  await options.configure?.(api, url);
  const status = await api('/api/status');
  assert.deepEqual(status.workers, { main: true, art: true, scene: true, gameplay: false });
  assert.equal(status.integrations.engine, false);
  const library = await api('/api/library', 'POST', {
    ...counter,
    tags: ['柜台'],
    styleVersion: 'qa-reference-v1',
    dataUrl: dataURL({ bytes: makeModel(counter), mime: 'model/gltf-binary' }),
  });
  const project = await api('/api/projects', 'POST', {
    mode: 'connected',
    title: '公司接口回归',
    brief: '厨房需要柜台和烤箱，烤箱门需要独立。',
    reference: { name: '本测试生成的替身参考图', dataUrl: dataURL(ref) },
    styleVersion: 'qa-reference-v1',
  });
  const projectPath = '/api/projects/' + project.id;
  await api(projectPath + '/start', 'POST', {});
  const state = (predicate, message) =>
    until(async () => {
      const p = await api(projectPath);
      if (p.status === 'attention' && !predicate(p))
        assert.fail(
          message + ' previous tasks ' + JSON.stringify(p.tasks.map((j) => [j.key, j.status, j.error])),
        );
      return predicate(p) && p;
    }, message);

  const pending = await state(
    (p) =>
      !!p.scene && p.tasks.some((t) => t.key === 'concept:oven' && t.status === 'waiting' && t.remote?.id),
    '占位场景与媒体任务并行',
  );
  const ovenObject = pending.scene.objects.find((o) => o.assetKey === 'oven');
  assert.equal(ovenObject.modelUrl, null);
  const moved = await api(projectPath + '/scene', 'PATCH', {
    version: pending.scene.version,
    changes: [{ id: ovenObject.id, x: 5, z: -2, rotation: 45 }],
  });
  const originalAnchor = moved.scene.objects.find((o) => o.id === ovenObject.id).anchors;
  const conceptJob = pending.tasks.find((t) => t.key === 'concept:oven').remote.id;
  await until(() => remote.polls.includes(conceptJob), '重启前至少查询一次同一任务');

  await options.beforeRestart?.(api, remote);
  await studio.close();
  studio = null;
  const pollsAtRestart = remote.polls.length;
  await open(); // The worker must recover remote identity from SQLite and issue GET.
  remote.release();
  return { remote, studio, library, projectPath, api, state, conceptJob, originalAnchor, pollsAtRestart };
}

test('angle revisions submit the confirmed images to the HTTP gateway and preserve previous GLB inputs', async t => {
  const { remote, projectPath, api, state } = await scenario(t, { maxInputImages: 3 });
  const asset = p => p.spec.assets.find(a => a.id === oven.id);
  const review = version => state(p => asset(p).modelCandidate?.version === version &&
    asset(p).modelCandidate.status === 'pending', '模型待审核 v' + version);
  let p = await review(1);
  const main = p.artifacts.findLast(f => f.kind === 'concept' && f.assetKey === oven.id);
  const edit = async (action, options = {}) => {
    p = await api(projectPath + '/concept-views', 'POST', {
      action, assetKey: oven.id, baseArtifactId: main.id, expectedRevision: asset(p).conceptViews?.revision || 0,
      ...options,
    });
  };
  await edit('begin');
  const side = makeConcept(counter, ref);
  await edit('upload', {view:'left', image:{dataUrl:dataURL(side)}});
  const firstSide = p.artifacts.findLast(f => f.kind === 'concept-view' && f.assetKey === oven.id);
  await edit('confirm', {primaryView:'front'});
  p = await review(2);
  const modelFile = p => p.artifacts.findLast(f => f.assetKey === oven.id && f.kind === 'model');
  const second = modelFile(p);
  assert.deepEqual(second.inputViews, [{artifactId: main.id, view:'front'}, {artifactId:firstSide.id, view:'left'}]);
  const modelJobs = () => remote.submissions.filter(job => job.stage === 'model');
  assert.deepEqual(modelJobs().at(-1).request.inputs.map(f => [f.view, f.base64]),
    [['front', concept.bytes.toString('base64')], ['left', side.bytes.toString('base64')]]);
  const countBefore = modelJobs().length;
  await edit('begin');
  await edit('generate', {view:'left', feedback:'保留托盘深度。'});
  p = await until(async () => {
    const latest = await api(projectPath);
    return latest.artifacts.some(f => f.kind === 'concept-view' && f.id !== firstSide.id) && latest;
  }, '补画左侧图');
  assert.equal(modelJobs().length, countBefore);
  const angleJob = remote.submissions.filter(job => job.stage === 'concept').at(-1);
  assert.equal(angleJob.request.inputs[0].base64, concept.bytes.toString('base64'));
  assert.match(angleJob.request.instructions, /左侧/);
  const newSide = p.artifacts.findLast(f => f.kind === 'concept-view');
  await edit('confirm', {primaryView:'front'});
  p = await review(3);
  assert.equal(modelFile(p).inputViews[1].artifactId, newSide.id);
  assert.deepEqual(p.artifacts.find(f => f.id === second.id).inputViews, second.inputViews);
  assert.deepEqual(asset(p).modelCandidate.artInputs.views.map(v => v.url), [main.url, newSide.url]);
  assert.equal(remote.unexpected.length, 0);
});

test('all five stage selections reach the real HTTP clients, including a live rebind and restart', async t => {
  const next = makeGateway({ sharedKey: 'new-supplier-key' });
  const nextUrl = await listen(next.server);
  t.after(() => new Promise(resolve => {
    next.server.close(resolve);
    next.server.closeAllConnections();
  }));
  let snapshot, binding;
  const primary = 'bundled-provider', secondary = 'other-provider';
  const { remote, state, conceptJob, pollsAtRestart } = await scenario(t, {
    sharedKey: 'shared-supplier-key',
    async configure(api, base) {
      const initial = await api('/api/model-settings');
      binding = Object.fromEntries(Object.keys(initial.stages).map(stage => [
        stage, { providerId: primary, model: 'selected-' + stage },
      ]));
      snapshot = await api('/api/model-settings', 'PUT', {
        revision: initial.revision,
        providers: [
          { id: primary, name: '主供应商', baseUrl: base + '/shared', apiKey: 'shared-supplier-key', concurrency: 2 },
          { id: secondary, name: '模型供应商', baseUrl: nextUrl + '/shared', apiKey: 'new-supplier-key', concurrency: 2 },
        ],
        stages: binding,
      });
    },
    async beforeRestart(api) {
      await api('/api/model-settings', 'PUT', {
        ...snapshot, stages: {
          ...binding,
          concept: { providerId: secondary, model: 'future-concept' },
          model: { providerId: secondary, model: 'new-model' },
        },
      });
    },
  });
  await state(p => p.spec.assets.find(a => a.id === 'oven')?.modelCandidate?.status === 'pending', '确保整张概念图生成了 3D 候选');
  const payload = chat => {
    const data = chat.messages.at(-1).content;
    return JSON.parse(Array.isArray(data) ? data[0].text : data);
  };
  assert.ok(remote.chats.some(c => c.model === 'selected-planning' && typeof payload(c).brief === 'string'));
  assert.ok(remote.chats.some(c => c.model === 'selected-brief' && payload(c).asset && payload(c).styleVersion));
  assert.ok(remote.chats.some(c => c.model === 'selected-scene' && Array.isArray(payload(c).assets)));
  assert.equal(remote.submissions.find(j => j.stage === 'concept').request.model, 'selected-concept');
  assert.ok(remote.polls.slice(pollsAtRestart).includes(conceptJob), '已提交任务重启后仍从原供应商读取');
  assert.deepEqual(next.submissions.map(j => [j.stage, j.request.model]), [['model', 'new-model'], ['model', 'new-model']]);
  assert.deepEqual(remote.submissions.filter(j => j.stage === 'model').map(j => j.request.model), []);
  assert.deepEqual([...remote.unexpected, ...next.unexpected], []);
});

test('connected workflow resumes after restart, repairs a GLB and joins the saved layout', async (t) => {
  const { remote, studio, library, projectPath, api, state, conceptJob, originalAnchor } = await scenario(t, {
    repeatFailure: false,
  });
  const reviewed = (version) =>
    state((p) => {
      const candidate = p.spec.assets.find((a) => a.id === 'oven')?.modelCandidate;
      return candidate?.status === 'pending' && candidate.version === version;
    }, '等待人工检查候选 v' + version);
  const first = await reviewed(1);
  assert.equal(first.scene.objects.find((o) => o.assetKey === 'oven').modelUrl, null);
  assert.ok(!studio.repo.cards().some((c) => c.id === first.id + '-oven'));
  assert.equal(first.tasks.find((t) => t.key === 'review:oven').status, 'blocked');
  assert.deepEqual(remote.unexpected, []);
  assert.deepEqual(
    remote.submissions.map((j) => j.stage),
    ['concept', 'model', 'model'],
  );
  const [conceptJobRequest, firstModel, secondModel] = remote.submissions;
  assert.equal(conceptJobRequest.request.inputs[0].base64, ref.bytes.toString('base64'));
  assert.equal(conceptJobRequest.request.inputs[0].role, 'reference');
  assert.equal(conceptJobRequest.id, conceptJob);
  assert.ok(remote.polls.filter((id) => id === conceptJob).length >= 2);
  for (const job of [firstModel, secondModel]) {
    assert.deepEqual(job.request.inputs.map(f => [f.role, f.base64]), [['concept', concept.bytes.toString('base64')]]);
    assert.deepEqual(job.request.asset.parts, oven.parts);
  }
  assert.ok(!first.tasks.some(t => t.op === 'segment'));
  assert.ok(firstModel.key && secondModel.key && firstModel.key !== secondModel.key);
  assert.match(secondModel.request.asset.repair, /door|炉门/);
  assert.equal(first.artifacts.filter((f) => f.kind === 'model' && f.assetKey === 'oven').length, 2);
  assert.equal(first.events.filter((e) => e.kind === 'repair').length, 1);

  const feedback = '机身改成蓝色，保留独立炉门。';
  await api(projectPath + '/model-review', 'POST', {
    assetKey: 'oven',
    version: 1,
    decision: 'revise',
    feedback,
  });
  const second = await reviewed(2);
  const reviewChat = remote.chats.map((c) => c.messages.at(-1).content)
    .find((content) => Array.isArray(content) && JSON.parse(content[0].text).artistFeedback === feedback);
  assert.ok(reviewChat, 'review feedback should reach the visual diagnosis gateway');
  const reviewEvidence = JSON.parse(reviewChat[0].text).evidence;
  const imageOf = (id) => reviewChat[reviewEvidence.find((e) => e.id === id).imageNumber].image_url.url;
  assert.equal(imageOf('concept'), dataURL(concept));
  assert.ok(!reviewEvidence.some(item => item.id.startsWith('part:')));
  assert.match(imageOf('model-preview'), /^data:image\/png;base64,/);
  assert.notEqual(imageOf('model-preview'), imageOf('concept'));
  assert.equal(reviewEvidence.find((e) => e.id === 'validation').validation.ok, true);
  assert.equal(second.spec.assets.find((a) => a.id === 'oven').modelReviewHistory[0].diagnosis.stage, 'concept');
  const revised = remote.submissions.slice(3);
  assert.deepEqual(
    revised.map((j) => j.stage),
    ['concept', 'model'],
  );
  assert.deepEqual(
    revised[0].request.inputs.map((f) => f.role),
    ['reference', 'concept'],
  );
  assert.ok(
    revised.every((j) => j.request.instructions.includes(feedback) && j.request.asset.reviewedVersion === 1),
  );
  assert.equal(new Set(remote.submissions.map((j) => j.key)).size, remote.submissions.length);
  assert.equal(second.scene.objects.find((o) => o.assetKey === 'oven').modelUrl, null);
  assert.ok(!studio.repo.cards().some((c) => c.id === first.id + '-oven'));
  await api(projectPath + '/model-review', 'POST', { assetKey: 'oven', version: 2, decision: 'approve' });
  const p = await state((p) => p.status === 'review', '外观通过后场景进入验收');
  assert.equal(studio.repo.cards().find((c) => c.id === first.id + '-oven').approval.candidateVersion, 2);
  assert.ok(remote.embeddingInputs.length);
  const briefChat = remote.chats.find((c) => Array.isArray(c.messages.at(-1).content));
  assert.ok(briefChat.messages.at(-1).content.some((c) => c.image_url?.url === dataURL(ref)));
  assert.ok(remote.chats.some((c) => c.model === 'mock-scene'));
  assert.deepEqual([...new Set(p.tasks.map((t) => t.role))].sort(), ['art', 'main', 'scene']);
  const placed = p.scene.objects.find((o) => o.assetKey === 'oven');
  assert.deepEqual([placed.x, placed.z, placed.rotation], [5, -2, 45]);
  assert.deepEqual(placed.anchors, originalAnchor);
  assert.deepEqual(studio.repo.file(placed.modelUrl).bytes, repaired);
  assert.equal(p.scene.objects.find((o) => o.assetKey === 'counter').assetVersion, library.id + '@1');
  assert.ok(p.tasks.every((t) => t.status === 'done' || t.status === 'skipped'));
  await api(projectPath + '/witness', 'POST', {
    version: p.scene.version,
    image: { dataUrl: dataURL(concept) },
    source: 'upload',
  });
  const approved = await api(projectPath + '/approve', 'POST', { version: p.scene.version });
  assert.equal(approved.reviewedVersion, p.scene.version);
  assert.equal(approved.status, 'complete');
});

test('repeated invalid model goes to human review and never replaces the placeholder', async (t) => {
  const { remote, studio, state, api, projectPath } = await scenario(t, { repeatFailure: true });
  const p = await state((p) => p.status === 'attention', '相同缺陷停止生成并转人工');
  assert.deepEqual(remote.unexpected, []);
  const failed = p.tasks.find((t) => t.key === 'import:oven');
  assert.equal(failed.status, 'blocked');
  assert.match(failed.error, /人工/);
  assert.equal(remote.submissions.filter((j) => j.stage === 'model').length, 2);
  assert.equal(p.events.filter((e) => e.kind === 'repair').length, 1);
  assert.equal(p.scene.objects.find((o) => o.assetKey === 'oven').modelUrl, null);
  assert.ok(!studio.repo.cards().some((c) => c.id === p.id + '-oven'));
  const replacement = await api('/api/library', 'POST', {
    name: '人工补交烤箱',
    parts: oven.parts,
    kind: 'oven',
    dataUrl: dataURL({ bytes: repaired, mime: 'model/gltf-binary' }),
  });
  await api(projectPath + '/replacement', 'POST', {
    assetKey: 'oven',
    assetId: replacement.id,
    version: replacement.version,
  });
  const fixed = await state((p) => p.status === 'review', '人工补交后场景恢复');
  assert.equal(fixed.scene.objects.find((o) => o.assetKey === 'oven').assetVersion, replacement.id + '@1');
  assert.equal(remote.submissions.filter((j) => j.stage === 'model').length, 2);
});

test('artist replaces the whole concept during an active model job and hands the approved model to the same scene slot', async (t) => {
  const { api, remote, projectPath, originalAnchor } = await scenario(t, { holdFirstModel: true });
  const ovenOf = project => project.spec.assets.find(a => a.id === 'oven');
  const artifact = (p, kind, part) => p.artifacts.findLast(
    f => !f.superseded && f.assetKey === 'oven' && f.kind === kind && (!part || f.part === part));
  const control = (p, action, input = {}, expectedStatus) => api(projectPath + '/model-production', 'POST', {
    action, assetKey: 'oven', expectedRevision: ovenOf(p).productionRevision ?? 0, ...input,
  }, expectedStatus);
  const reviewed = (version) => until(async () => {
    const p = await api(projectPath), candidate = ovenOf(p).modelCandidate;
    return candidate?.status === 'pending' && candidate.version >= version && p;
  }, '等待本轮模型');
  await until(() => remote.polls.includes(remote.submissions.find(j => j.stage === 'model')?.id),
    '首轮整机模型已在等待供应商');
  let p = await api(projectPath);
  const first = p;
  p = await control(p, 'pause');
  assert.equal(ovenOf(p).productionPaused, true);
  await control(first, 'resume', {}, 409);
  const base = artifact(p, 'concept').id;
  await control(p, 'adopt', { stage: 'concept', baseArtifactId: 'old', image: { dataUrl: dataURL(ref) } }, 409);
  p = await control(p, 'adopt', { stage: 'concept', baseArtifactId: base, image: { dataUrl: dataURL(ref) } });
  assert.equal(ovenOf(p).productionPaused, false);
  // The new revision can finish before an old supplier request returns.
  p = await reviewed(1);
  const currentCandidate = ovenOf(p).modelCandidate;
  assert.equal(remote.submissions.filter(j => j.stage === 'concept').length, 1);
  const latestModel = remote.submissions.findLast(j => j.stage === 'model');
  assert.equal(latestModel.request.inputs[0].base64, ref.bytes.toString('base64'));
  remote.releaseOldModel();
  await delay(35);
  p = await api(projectPath);
  assert.deepEqual(ovenOf(p).modelCandidate, currentCandidate);
  assert.equal(p.tasks.find(j => j.key === 'model:oven').status, 'done');
  assert.equal(p.scene.objects.find(o => o.assetKey === 'counter').modelUrl !== null, true);

  p = await control(p, 'pause');
  const beforeInvalidEdit = p;
  await control(p, 'adopt', {
    stage: 'segment', part: 'door', baseArtifactId: base, image: { dataUrl: dataURL(ref) },
  }, 422);
  p = await api(projectPath);
  assert.deepEqual(p.artifacts, beforeInvalidEdit.artifacts);
  assert.equal(ovenOf(p).productionPaused, true);
  const manual = await api('/api/library', 'POST', {
    name: '手调炉门', kind: 'oven', parts: oven.parts,
    dataUrl: dataURL({ bytes: repaired, mime: 'model/gltf-binary' }),
  });
  await control(p, 'adopt', { stage: 'model', baseArtifactId: artifact(p, 'model').id, assetId: manual.id, assetVersion: manual.version });
  const placed = await until(async () => {
    const state = await api(projectPath);
    return state.status === 'review' && state.scene.objects.find(o => o.assetKey === 'oven');
  }, '手调模型自动接入场景');
  assert.equal(placed.assetVersion, manual.id + '@' + manual.version);
  assert.deepEqual(placed.anchors, originalAnchor);
  assert.equal(placed.x, 5);
  assert.deepEqual(remote.unexpected, []);
});

test('feedback before a first candidate reaches its catalog card and a later manual edit supersedes its instructions', async t => {
  const { api, remote, projectPath, studio } = await scenario(t, { holdFirstModel: true, ovenDescription: '红色烤箱' });
  const ovenOf = p => p.spec.assets.find(a => a.id === 'oven');
  const control = (p, action, input = {}) => api(projectPath + '/model-production', 'POST', {
    assetKey: 'oven', expectedRevision: ovenOf(p).productionRevision ?? 0, action, ...input,
  });
  await until(() => remote.polls.includes(remote.submissions.find(j => j.stage === 'model')?.id), '等待首轮整机模型');
  let p = await control(await api(projectPath), 'pause');
  assert.deepEqual(ovenOf(p).requirements.colors, ['red']);
  assert.equal(ovenOf(p).modelCandidate, undefined);
  const feedback = '机身改成蓝色。';
  await control(p, 'revise', { fromStage: 'concept', feedback });
  p = await until(async () => {
    const state = await api(projectPath);
    return ovenOf(state).modelCandidate?.status === 'pending' && state;
  }, '首个返工候选');
  assert.equal(ovenOf(p).modelCandidate.version, 1);
  assert.match(remote.submissions.findLast(j => j.stage === 'concept').request.instructions, /机身改成蓝色/);
  remote.releaseOldModel();
  p = await api(projectPath + '/model-review', 'POST', { assetKey: 'oven', version: 1, decision: 'approve' });
  const card = studio.repo.cards().find(c => c.id === p.id + '-oven');
  assert.equal(card.approval.featureEvidence, 'unverified-after-revision');
  assert.deepEqual(card.revisionNotes, [feedback]);
  assert.equal(card.requirements, undefined);

  p = await control(p, 'pause');
  const base = p.artifacts.findLast(f => f.assetKey === 'oven' && f.kind === 'concept' && !f.superseded);
  const previousCount = remote.submissions.length;
  await control(p, 'adopt', { stage: 'concept', baseArtifactId: base.id, image: { dataUrl: dataURL(ref) } });
  const next = await until(() => remote.submissions.slice(previousCount).find(j => j.stage === 'model'), '手改后直接基于整图生成模型');
  assert.equal(next.request.inputs[0].base64, ref.bytes.toString('base64'));
  assert.doesNotMatch(next.request.instructions || '', /蓝色/);
  assert.equal(next.request.asset.artistFeedback, undefined);
});
