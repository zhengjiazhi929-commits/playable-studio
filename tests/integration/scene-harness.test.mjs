import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createStudio } from '../../apps/api/server.mjs';
import { task } from '../../core/task-state.mjs';
import { inspectBatch, protectArtistEdits } from '../../workflows/scene-inspection.mjs';
import { localSceneContract } from '../../agents/planning/scene-requirements.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'scene-harness-'));
  const app = createStudio({directory,env:{}});
  t.after(async () => { await app.close(); await rm(directory,{force:true,recursive:true}); });
  const {id} = app.harness.create({title:'测试餐厅',brief:'一个柜台，一个烤箱。柜台的位置可由地编自行决定。',mode:'local'});
  return {...app,id};
}

const slot = (id,x,z) => ({id,assetKey:id,name:id,kind:'prop',x,z,rotation:0,modelUrl:null,anchors:[]});

async function waitFor(app, condition) {
  for (let i=0;i<400;i++) {
    const p = app.repo.get(app.id);
    if (condition(p)) return p;
    await delay(10);
  }
  const p = app.repo.get(app.id);
  assert.fail(JSON.stringify({status:p.status,repair:p.sceneRepair,feedback:p.sceneFeedback,tasks:p.tasks}));
}

function queueCheck(app, bounds, locked=false) {
  return app.repo.change(app.id, p => {
    p.status = 'running';
    p.scene = {version:1,objects:[{...slot('a',0,0),artistLocked:true},{...slot('b',0,0),artistLocked:locked}]};
    p.spec.spatial = {phases:[],rules:[],floors:[{id:'shop',y:0,bounds}]};
    p.tasks = [{...task('layout'),status:'done'}];
    inspectBatch(p,app.repo,p.tasks[0],'graybox');
  });
}

test('a graybox collision starts a scoped repair, rechecks all objects and preserves an artist lock', async t => {
  const app = await fixture(t);
  const p = queueCheck(app,[-4,-4,4,4]);
  const first = p.sceneFeedback[0];
  assert.deepEqual(first.editableIds,['b']);
  assert.ok(p.sceneInspection.issues.some(i => i.code === 'COLLISION'));
  app.harness.pump();
  const fixed = await waitFor(app,p => p.sceneRepair?.status === 'resolved');
  assert.equal(fixed.sceneInspection.ok,true);
  assert.equal(fixed.sceneFeedback[0].status,'applied');
  assert.deepEqual(fixed.scene.objects[0],p.scene.objects[0]);
  assert.ok(fixed.scene.version > p.scene.version);
  assert.equal(fixed.artifacts.filter(a=>a.kind === 'graybox-check').length,2);
});

test('an unsatisfiable layout stops after two attempts; an unchanged failing layout cannot be adopted', async t => {
  const app = await fixture(t);
  queueCheck(app,[-0.5,-0.5,0.5,0.5]);
  app.harness.pump();
  const stop = await waitFor(app,p => p.sceneRepair?.status === 'manual');
  assert.equal(stop.sceneRepair.attempts,2);
  assert.equal(stop.tasks.filter(t=>t.op === 'feedback' && t.status === 'done').length,2);
  const row = stop.sceneFeedback.find(r=>r.status==='manual');
  assert.ok(row.issues.length);
  assert.throws(() => app.harness.sceneProduction.manualScene(app.id,{feedbackId:row.id,version:stop.scene.version,keepCurrent:true}), /空间问题/);
});

test('both locked objects go straight to art; resuming after an unrelated inspection does not schedule duplicate repair jobs', async t => {
  const app = await fixture(t);
  const p = queueCheck(app,[-4,-4,4,4],true);
  assert.equal(p.sceneRepair.attempts,0);
  assert.equal(p.sceneRepair.status,'manual');
  const again = app.repo.change(app.id, p => inspectBatch(p,app.repo,p.tasks[0],'graybox'));
  assert.equal(again.sceneFeedback.length,1);
  assert.equal(again.tasks.length,1);
});

test('scene specs preserve hard vs discretionary requirements and check references to actual assets', async t => {
  const app = await fixture(t);
  const p = await app.harness.workbench.plan(app.id);
  assert.ok(p.spec.sceneRequirements.flexible.some(row=>row.text.includes('地编')));
  const [a,b] = p.spec.assets;
  assert.ok(a && b);
  const values = {sceneRequirements:{required:[{text:'玩家需要从柜台走到烤箱。'}],flexible:p.spec.sceneRequirements.flexible},
    spatial:{phases:[],floors:[{id:'shop',y:0,bounds:[-7,-4,7,4]}],floorByObjectId:{[a.id]:'shop'},
      rules:[{type:'route',fromId:a.id,toId:b.id,source:'玩家需要从柜台走到烤箱。'}]}};
  const edit = (version,v) => app.harness.workbench.edit(app.id,{section:'scene-contract',version,values:v});
  const updated = await edit(p.spec.revision,values);
  assert.deepEqual(app.repo.get(app.id).spec.spatial,values.spatial);
  await assert.rejects(edit(p.spec.revision,values),/规格已更新/);
  await assert.rejects(edit(updated.spec.revision,{...values,spatial:{...values.spatial,floorByObjectId:{typo:'shop'}}}),/楼层分配/);
  await assert.rejects(edit(updated.spec.revision,{...values,spatial:{...values.spatial,
    rules:[{...values.spatial.rules[0],source:p.spec.sceneRequirements.flexible[0].text}]}}),/不能作为强制/);
  const phases = localSceneContract(['开局只有一层，电梯解锁后才显示二层。'],[{id:'upper',name:'二层'},{id:'lift',name:'电梯'}]);
  assert.deepEqual(phases.spatial.rules.map(r=>[r.objectId,r.phase,r.visible]),[['upper','initial',false],['upper','unlocked',true]]);
  assert.deepEqual(localSceneContract(['开局只有一层。'],[{id:'building',name:'二层汉堡店场景'}]).spatial.rules,[]);
});

test('equivalent engine readbacks and moving a placeholder do not approve its size; actually resizing it does', () => {
  const old = {objects:[slot('oven',0,0)]};
  const p = {scene:{objects:[{...old.objects[0],engineTransform:{y:0,euler:[0,360,0],scale:[1,1,1]}}]}};
  protectArtistEdits(p,old);
  const oven = p.scene.objects[0];
  assert.equal(oven.artistLocked,undefined);
  oven.x = 2; protectArtistEdits(p,old);
  assert.equal(oven.artistLocked,true);
  assert.equal(oven.referenceSize,undefined);
  oven.engineTransform.scale = [2,0.5,1]; protectArtistEdits(p,old);
  assert.deepEqual(oven.referenceSize,[2,0.5,1]);
});
