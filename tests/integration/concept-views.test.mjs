import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStudio } from '../../apps/api/server.mjs';
import { validateSpec } from '../../agents/planning/parse-spec.mjs';
import { getTask, task, addArtifact, lastFile } from '../../core/task-state.mjs';
import { selectedModelViews } from '../../workflows/concept-views.mjs';
import { makeModel } from '../../capabilities/tools/model-production/tools.mjs';

const image = { dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQI12P4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==' };
const bytes = Buffer.from(image.dataUrl.split(',')[1], 'base64');

async function until(check) {
  for (let i = 0; i < 250; i++) {
    const result = check();
    if (result) return result;
    await delay(10);
  }
  assert.fail('视角任务未完成');
}

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'concept-views-'));
  const app = createStudio({ directory, env: {}, pollMs: 5, ...options });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const { id } = app.harness.create({ title: '汉堡店', brief: '在店内摆放一个汉堡机' });
  const read = () => app.repo.get(id);
  const p = app.repo.change(id, project => {
    if (options.provider) project.mode = 'connected';
    project.plannedAt = new Date().toISOString();
    project.spec = validateSpec({ summary: '汉堡店', assets: [{ id: 'grill', name: '汉堡机', kind: 'oven', parts: ['body'] }] });
    const asset = project.spec.assets[0];
    asset.match = { status: 'new' };
    const img = app.repo.saveFile(bytes, 'image/png');
    project.references = [{ name: '风格图', url: img, source: 'user' }];
    addArtifact(project, task('brief', [], asset), 'brief',
      app.repo.saveFile(Buffer.from('{"description":"汉堡机"}'), 'application/json'), '描述');
    addArtifact(project, task('concept', [], asset), 'concept', img, '主图');
  });
  const base = lastFile(p, 'concept', 'grill');
  const post = async (input, path = 'concept-views') => {
    const current = read();
    const res = await fetch(origin + '/api/projects/' + id + '/' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        assetKey: 'grill', baseArtifactId: lastFile(current, 'concept', 'grill').id,
        expectedRevision: current.spec.assets[0].conceptViews?.revision ?? 0, ...input,
      }),
    });
    return { status: res.status, body: await res.json() };
  };
  return { app, id, post, base, read };
}

test('角度版本、并发修改与主图换版独立；草稿选图在开始制作后保留', async t => {
  const { app, id, post, base, read } = await fixture(t);
  assert.equal((await post({action:'generate', view:'left'})).status, 409);
  const first = await post({action:'upload', view:'left', image});
  assert.equal(first.status, 200);
  const left1 = first.body.artifacts.at(-1);
  assert.equal(left1.baseArtifactId, base.id);
  assert.equal((await post({action:'upload', view:'left', image, expectedRevision:0})).status, 409);
  assert.equal((await post({action:'upload', view:'left', image})).body.artifacts.at(-1).version, 2);
  assert.equal((await post({action:'select', view:'left', artifactId:left1.id})).status, 200);
  assert.equal((await post({action:'confirm', primaryView:'left'})).status, 422);
  assert.equal((await post({action:'confirm', primaryView:'front'})).status, 200);
  await post({action:'upload', requestId:'new-main', image}, 'concept-proposal');
  const p = read(), current = lastFile(p, 'concept', 'grill');
  assert.notEqual(current.id, base.id);
  assert.throws(() => selectedModelViews(p, p.spec.assets[0], current), /确认/);
  assert.equal((await post({action:'confirm', baseArtifactId:base.id})).status, 409);
  assert.equal((await post({action:'select', view:'left', artifactId:left1.id})).status, 200);
  const started = app.harness.start(id);
  assert.equal(getTask(started,'concept:grill').status, 'done');
  await delay(60);
  assert.equal(getTask(read(),'model:grill').attempt, 0);
  assert.equal((await post({action:'confirm', primaryView:'front'})).status, 200);
  const glb = await until(() => lastFile(read(), 'model', 'grill'));
  assert.deepEqual(glb.inputViews, [{artifactId:current.id,view:'front'}, {artifactId:left1.id,view:'left'}]);
  const repeat = await post({action:'confirm',primaryView:'front'});
  assert.equal(repeat.status, 200);
  assert.equal(lastFile(repeat.body, 'model', 'grill').id, glb.id);
  const single = await post({action:'single'});
  assert.equal(single.status, 200);
  const next = await until(() => { const f = lastFile(read(), 'model', 'grill'); return f && f.id !== glb.id && f; });
  assert.deepEqual(next.inputViews, [{artifactId:current.id,view:'front'}]);
  assert.deepEqual(read().artifacts.find(f=>f.id===glb.id).inputViews, glb.inputViews);
});

test('联网草稿可调度单角度生成并恢复查询；更改视角后迟到结果不能被采用', async t => {
  const submissions = [], polls = [];
  let ready = false;
  const provider = {
    submit: async payload => {
      submissions.push(payload);
      if (payload.stage === 'model') return {id:'mesh',status:'done',files:[{bytes:makeModel({id:'grill',kind:'oven',parts:['body']}),mime:'model/gltf-binary'}]};
      return {id:'image-' + submissions.length, status:'waiting'};
    },
    poll: async id => {
      polls.push(id);
      return ready ? { id, status:'done', files:[{mime:'image/png', bytes}] } : {id,status:'waiting'};
    },
  };
  const { app, id, post, base, read } = await fixture(t, {provider, env:{ STUDIO_3D_MAX_INPUT_IMAGES:'3' }});
  assert.equal((await post({action:'generate',view:'left',feedback:'托盘伸出'})).status, 200);
  await until(() => polls.length);
  assert.equal(submissions.length, 1);
  assert.match(submissions[0].instructions, /左侧.*|托盘/);
  assert.equal((await post({action:'confirm'})).status, 409);
  ready = true;
  const left = await until(() => read().artifacts.find(f=>f.kind==='concept-view'));
  assert.equal(read().status, 'draft');
  assert.equal(left.baseArtifactId, base.id);
  assert.equal(left.view, 'left');
  assert.equal((await post({action:'confirm',primaryView:'front'})).status, 200);
  ready = false;
  assert.equal((await post({action:'generate',view:'back'})).status, 200);
  await until(() => polls.includes('image-2'));
  assert.equal((await post({action:'single'})).status, 200);
  ready = true;
  await until(() => app.harness.mediaJobs.pending.size === 0);
  assert.equal(read().artifacts.filter(f=>f.kind==='concept-view').length, 1);
  assert.deepEqual(read().spec.assets[0].conceptViews.selected, []);
  assert.equal((await post({action:'select',view:'left',artifactId:left.id})).status, 200);
  assert.equal((await post({action:'confirm',primaryView:'front'})).status, 200);
  app.harness.start(id);
  await until(() => submissions.some(call=>call.stage==='model'));
  const model = submissions.find(call=>call.stage==='model');
  assert.deepEqual(model.inputs.map(file => file.view), ['front','left']);
});

test('首张主图出来前可预留或取消；预留只挡本资产的首次建模', async t => {
  const { app, id, read } = await fixture(t);
  app.repo.change(id, p => {
    p.artifacts = [];
    p.spec = validateSpec({summary:'汉堡店',assets:[
      {id:'grill',name:'汉堡机',kind:'oven',parts:['body']},
      {id:'table',name:'餐桌',kind:'table',parts:['body']},
    ]});
    for (const asset of p.spec.assets) asset.match = {status:'new'};
  });
  async function post(input) {
    const url = 'http://127.0.0.1:' + app.server.address().port + '/api/projects/' + id + '/concept-views';
    const response = await fetch(url, {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(input)});
    assert.equal(response.status, 200);
    return response.json();
  }
  await post({action:'reserve',assetKey:'grill',expectedRevision:0});
  await post({action:'reserve',assetKey:'table',expectedRevision:0});
  await post({action:'unreserve',assetKey:'table',expectedRevision:1});
  app.harness.start(id);
  const main = await until(() => lastFile(read(), 'concept', 'grill'));
  await until(() => lastFile(read(), 'model', 'table'));
  assert.equal(getTask(read(),'layout').status, 'done');
  assert.equal(getTask(read(),'model:grill').attempt, 0);
  await post({action:'single',assetKey:'grill',baseArtifactId:main.id,expectedRevision:1});
  await until(() => lastFile(read(), 'model', 'grill'));
});
