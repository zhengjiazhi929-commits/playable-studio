import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createStudio } from '../../apps/api/server.mjs';
import { addArtifact } from '../../core/task-state.mjs';
import { sceneBreakdownPanel } from '../../apps/web/pages/scene-breakdown.js';
import { specHTML } from '../../apps/web/pages/spec-workbench.js';

const image = { dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQI12P4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==' };

test('场景资产方案保存来源、修订和图片，对重复与过期提交分别处理，不启动模型任务', async t => {
  const directory = await mkdtemp(join(tmpdir(),'scene-breakdowns-test-'));
  const app = createStudio({directory,env:{}});
  await new Promise(resolve => app.server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await app.close();await rm(directory,{recursive:true,force:true});});
  const origin = 'http://127.0.0.1:'+app.server.address().port;
  const initial = app.harness.create({title:'店',brief:'从餐厅场景识别餐桌和柜台。'});
  const seed = app.repo.change(initial.id,p=>{
    p.spec.revision=1;
    p.spec.assets=[{id:'restaurant',kind:'environment',name:'餐厅场景',parts:['body']},{id:'counter',kind:'counter',name:'柜台',parts:['body']}];
    const url=app.repo.saveFile(Buffer.from('<svg>test</svg>'),'image/svg+xml');
    for(const a of p.spec.assets) addArtifact(p,{assetKey:a.id,key:'concept:'+a.id},'concept',url,'图');
  });
  const post = async data => {
    const res=await fetch(origin+'/api/projects/'+initial.id+'/scene-breakdowns',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data)});
    return {status:res.status,p:await res.json()};
  };
  const [concept,otherConcept] = seed.artifacts;
  const first={sceneKey:'restaurant',conceptArtifactId:concept.id,baseVersion:0,mode:'split',assetNames:['餐桌','柜台'],image,
    assetImages:[{name:'柜台',image}],note:'餐桌和柜台的布局'};
  assert.equal((await post({...first,sceneKey:undefined,assetKey:'restaurant'})).status,400);
  assert.equal((await post({...first,sceneKey:'counter',conceptArtifactId:otherConcept.id})).status,422);
  assert.deepEqual(app.repo.get(seed.id),seed);
  assert.equal((await post({...first,conceptArtifactId:otherConcept.id})).status,409);
  assert.equal((await post({...first,assetImages:[{name:'手柄',image}]})).status,422);
  assert.equal((await post({...first,image:null})).status,422);
  const [a,b]=await Promise.all([post(first),post(first)]);
  assert.deepEqual(a,b); assert.equal(a.status,200);
  const saved=a.p.sceneBreakdowns[0];
  assert.equal(saved.version,1);assert.equal(saved.conceptVersion,1);assert.equal(saved.conceptUrl,concept.url);
  assert.equal(saved.assetImages[0].name,'柜台');assert.equal(saved.reviewStatus,'pending');
  assert.equal((await fetch(origin+saved.url)).headers.get('content-type'),'image/png');
  assert.deepEqual(seed.tasks,a.p.tasks);assert.deepEqual(seed.spec,a.p.spec);assert.deepEqual(seed.artifacts,a.p.artifacts);
  assert.equal((await post({...first,note:'过期修改'})).status,409);
  const whole={sceneKey:'restaurant',conceptArtifactId:concept.id,baseVersion:1,mode:'whole',assetNames:[]};
  const second=await post(whole);
  assert.equal(second.status,200);assert.equal(second.p.sceneBreakdowns.length,2);
  assert.equal(second.p.sceneBreakdowns.at(-1).mode,'whole');
  assert.equal(second.p.sceneBreakdowns.at(-1).url,null);
  const updated=app.repo.change(seed.id,p=>addArtifact(p,{key:'concept:restaurant',assetKey:'restaurant'},'concept',concept.url,'新版'));
  assert.equal((await post(whole)).status,409);
  const fresh={...first,conceptArtifactId:updated.artifacts.at(-1).id,baseVersion:2};
  const mixed=await Promise.all([post({...fresh,note:'A'}),post({...fresh,note:'B'})]);
  assert.deepEqual(mixed.map(r=>r.status).sort(),[200,409]);
  const last = app.repo.get(seed.id);
  assert.equal(last.sceneBreakdowns.at(-1).conceptVersion,2);
  const layout = specHTML(last,'layout');
  assert.match(layout,/data-scene-breakdown="restaurant"/);
  assert.doesNotMatch(layout,/data-scene-breakdown="counter"/);
  const firstView = sceneBreakdownPanel(last,last.spec.assets[0],'1');
  for (const expected of ['data-scene-version','来源概念图 v1','场景分解图 v1','场景资产清单','独立资产图','餐桌和柜台的布局']) {
    assert.ok(firstView.includes(expected), expected);
  }
  assert.match(sceneBreakdownPanel(last,last.spec.assets[0],'2'), /场景整体制作/);
  app.repo.change(initial.id,p=>{p.status='running';});
  assert.equal((await post({...fresh,baseVersion:3})).status,409);
});
