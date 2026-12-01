import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStudio } from '../../apps/api/server.mjs';
import { addArtifact, task } from '../../core/task-state.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQI12P4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const image = { name:'修改.png', dataUrl:'data:image/png;base64,' + png };

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'concept-proposals-'));
  const app = createStudio({directory, env:{}});
  await new Promise(resolve => app.server.listen(0,'127.0.0.1',resolve));
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  t.after(async () => { await app.close(); await rm(directory, {recursive:true, force:true}); });
  const created = app.harness.create({ title:'快餐店', brief:'给快餐店制作柜台和一张桌子。' });
  const project = app.repo.change(created.id, p => {
    p.spec.assets = [
      {id:'desk', name:'售卖台', match:{status:'review'}},
      {id:'table', name:'餐桌', match:{status:'new'}},
    ];
    const brief = app.repo.saveFile(Buffer.from('{"description":"圆角"}'), 'application/json');
    const concept = app.repo.saveFile(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml');
    for (const a of p.spec.assets) {
      // Drafts may contain older artifacts with no explicit version or planned tasks.
      addArtifact(p,task('brief', [], a),'brief',brief,'美术描述');
      addArtifact(p,task('concept', [], a),'concept',concept,'概念图');
    }
  });
  const path = origin + '/api/projects/' + project.id;
  const post = async data => {
    const res = await fetch(path + '/concept-proposal', {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(data),
    });
    return {status:res.status, p:await res.json()};
  };
  return {app,project,origin,post,get:async ()=>(await fetch(path)).json()};
}

test('草稿可按图反馈、上传及恢复；历史内容与待处理反馈保留，生产进度保持原样', async t => {
  const {project,origin,post,get} = await fixture(t);
  const [brief,original,,otherImage] = project.artifacts;
  const base = {assetKey:'desk', baseArtifactId:original.id};
  const feedback = {...base, requestId:'feedback-1', action:'feedback', feedback:'柜台稍微矮一点'};
  const saved = await post(feedback);
  assert.equal(saved.status,200);
  const note = saved.p.conceptProposalFeedback[0];
  assert.equal(note.feedback,feedback.feedback);
  assert.equal(note.baseVersion,1);
  assert.equal(note.baseArtifactId,original.id);
  assert.equal(note.briefArtifactId,brief.id);
  assert.equal(note.status,'pending');
  assert.deepEqual(saved.p.artifacts,project.artifacts);
  assert.equal((await post(feedback)).p.updatedAt,saved.p.updatedAt);
  assert.equal((await post({...feedback,feedback:'换一个颜色'})).status,409);

  const upload = {...base, action:'upload', requestId:'manual-edit', feedback:'用户手改', image};
  const [first,replay] = await Promise.all([post(upload),post(upload)]);
  assert.equal(first.status,200);
  assert.deepEqual(first,replay);
  const uploaded = first.p.artifacts.at(-1);
  assert.equal(uploaded.version,2);
  assert.equal(uploaded.source,'manual');
  assert.deepEqual(uploaded.inputArtifactIds,[brief.id,original.id]);
  assert.equal(uploaded.feedback,'用户手改');
  const originalBytes = await fetch(origin+original.url);
  assert.equal(originalBytes.headers.get('content-type'),'image/svg+xml');
  const bytes = await fetch(origin+uploaded.url);
  assert.equal(bytes.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()),Buffer.from(png,'base64'));
  assert.equal((await post({...feedback,requestId:'stale'})).status,409);
  assert.equal((await post({...upload,requestId:'stale-upload'})).status,409);
  const restore = {...base,baseArtifactId:uploaded.id,action:'restore',fromArtifactId:original.id,requestId:'restore-v1'};
  assert.equal((await post({...restore,fromArtifactId:otherImage.id})).status,422);
  assert.equal((await post({...restore,fromArtifactId:brief.id})).status,422);
  const restored = await post(restore);
  assert.equal(restored.status,200);
  const v3 = restored.p.artifacts.at(-1);
  assert.equal(v3.version,3);
  assert.equal(v3.url,original.url);
  assert.equal(v3.baseArtifactId,uploaded.id);
  assert.equal(v3.fromArtifactId,original.id);
  assert.deepEqual(v3.inputArtifactIds,[brief.id,uploaded.id,original.id]);
  const latest = await get();
  assert.deepEqual(latest.artifacts.slice(0,4),project.artifacts);
  assert.deepEqual(latest.conceptProposalFeedback,[note]);
  assert.deepEqual(latest.tasks,project.tasks);
  assert.deepEqual(latest.spec,project.spec);
  assert.equal(latest.status,'draft');
  assert.equal(latest.scene,null);
  assert.deepEqual((await post(restore)).p,latest);
  assert.deepEqual((await post(upload)).p,latest);
});

test('并发修改只接受一个基于当前图的操作，并拒绝不完整或非草稿项目', async t => {
  const {app, project, post,get} = await fixture(t);
  const [brief,original] = project.artifacts;
  const base = {assetKey:'desk',baseArtifactId:original.id,action:'upload',image};
  assert.equal((await post({...base,requestId:'bad-image',image:{dataUrl:'data:image/png;base64,AAAA'}})).status,400);
  assert.equal((await post(base)).status,400);
  assert.equal((await post({...base,action:'feedback',requestId:'blank',feedback:' '})).status,422);
  assert.equal((await post({...base,action:'restore',requestId:'missing-history'})).status,400);
  assert.deepEqual(await get(),project);
  const results = await Promise.all(['a','b'].map(requestId=>post({...base,requestId})));
  assert.deepEqual(results.map(x=>x.status).sort(),[200,409]);
  const p = await get();
  assert.equal(p.artifacts.length,5);
  const current = {...base,baseArtifactId:p.artifacts.at(-1).id,requestId:'late'};
  app.repo.change(p.id,p=>{p.status='running';});
  assert.equal((await post(current)).status,409);
  app.repo.change(p.id,p=>{p.status='draft'; p.artifacts=p.artifacts.filter(f=>f.id!==brief.id);});
  assert.equal((await post(current)).status,409);
  assert.equal((await post({...base,assetKey:'unknown',requestId:'unknown'})).status,409);
});
