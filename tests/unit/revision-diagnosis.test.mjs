import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { diagnoseRevision } from '../../review/model-review.mjs';
import { makeReference, makePartImage, makeModel } from '../../capabilities/tools/model-production/tools.mjs';

const oven = { id: 'oven', name: '烤箱', kind: 'oven', parts: ['body', 'door'] };
const unclear = { code: 'REVISION_CLARIFICATION_REQUIRED', status: 422 };

test('artist override works offline or connected; ambiguous offline feedback keeps the revision undecided', () => {
  assert.deepEqual(diagnoseRevision({}, { mode: 'connected' }, oven, {
    feedback: '把手没了', fromStage: 'model',
  }, {}), { stage: 'model', source: 'artist', reason: '按美术指定从3D 模型返工。', evidence: [] });
  assert.equal(diagnoseRevision({}, { mode: 'local' }, oven, { feedback: '拆件图' }, {}).stage, 'segment');
  assert.equal(diagnoseRevision({}, { mode: 'local' }, oven, {
    feedback: '概念图已经正确，请把3D模型的材质改成蓝色。',
  }, {}).stage, 'model');
  assert.equal(diagnoseRevision({}, { mode: 'local' }, oven, {
    feedback: '把拆件图上炉门的底色换成蓝色。',
  }, {}).stage, 'segment');
  assert.throws(() => diagnoseRevision({}, { mode: 'connected' }, oven, { feedback: '把手没了' }, {}), { code: 'MODEL_GATEWAY_UNAVAILABLE' });
  for (const feedback of ['把手没了', '概念图上有把手，成品没有', '看起来不对']) {
    assert.throws(() => diagnoseRevision({}, { mode: 'local' }, oven, {feedback}, {}), unclear);
  }
});

test('partial-production diagnosis cites the actual split images, and asks for clarification on missing evidence', async (t) => {
  const files = new Map([['/concept', makeReference()], ['/door', makePartImage(oven, 'door')]]);
  const repo = { file: (url) => files.get(url) };
  const project = { mode: 'connected', artifacts: [
    { kind: 'concept', assetKey: 'oven', url: '/concept' },
    { kind: 'segment', assetKey: 'oven', part: 'door', url: '/door' },
  ] };
  let answer;
  const requests = [];
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    requests.push(body.messages[1].content);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({choices: [{ message: { content: JSON.stringify(answer) } }]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const env = { STUDIO_MODEL_URL: 'http://127.0.0.1:'+server.address().port, STUDIO_MODEL: 'visual-test', STUDIO_MODEL_KEY: 'test' };
  const asset = { ...oven, modelCandidate: {
    status:'superseded', conceptUrl:'/rejected-concept', url:'/rejected-model', validationUrl:'/rejected-validation',
    artInputs:{briefUrl:'/rejected-brief',partUrls:{door:'/rejected-door'}},
  } };
  const modelTask = {key:'model:oven',status:'queued'};
  project.tasks = [modelTask];
  project.artifacts.push({kind:'model', assetKey:'oven', url:'/failed-geometry-before-technical-repair'});
  project.artifacts.unshift({kind:'model', assetKey:'oven', url:'/rejected-model', superseded:true});
  project.artifacts.push({kind:'segment', assetKey:'oven', part:'door', url:'/rejected-door', superseded:true});
  const run = () => diagnoseRevision(repo,project,asset,{ feedback:'把手没了' },env);

  answer = {step:'segment',reason:'概念图中有把手，炉门拆件图缺少把手。',evidence:['concept','part:door']};
  const result = await run();
  assert.equal(result.stage,'segment');
  assert.equal(result.source,'visual-agent');
  assert.deepEqual(result.evidence,[{id:'concept',url:'/concept'},{id:'part:door',url:'/door'}]);
  assert.equal(JSON.parse(requests[0][0].text).candidateVersion, null);
  assert(!requests[0][0].text.includes('rejected'));
  assert.deepEqual(requests[0].slice(1).map(x=>x.image_url.url), [...files.values()].map(f=>'data:'+f.mime+';base64,'+f.bytes.toString('base64')));

  answer = {step:'model',reason:'3D 少了把手。',evidence:['part:door']};
  await assert.rejects(run,unclear);
  answer = {step:'clarify',question:'缺少把手的是炉门拆件图，还是最终 3D 模型？'};
  await assert.rejects(run,{...unclear,message:answer.question});
  answer = {step:'model',reason:'虚构的预览',evidence:['never-provided']};
  await assert.rejects(run,{code:'INVALID_MODEL_OUTPUT'});

  modelTask.status = 'done';
  project.artifacts.push({kind:'model', assetKey:'oven', url:'/candidate'});
  files.set('/candidate', {bytes:makeModel(oven), mime:'model/gltf-binary'});
  answer = {step:'model',reason:'炉门拆件图中有把手，模型多视图中缺少立体把手。',evidence:['part:door','model-preview']};
  assert.equal((await run()).stage,'model');
});
