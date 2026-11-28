import test from 'node:test';
import assert from 'node:assert/strict';
import {unzipSync,strFromU8} from 'fflate';
import {buildProjectFiles,buildProjectZip} from '../src/engineExport.js';
import {initialProgress,interactProgress} from '../src/workshop.js';
const spec={title:'Supply Workshop',summary:'Collect and deliver',rules:[],runtime:{goal:3,capacity:2,reward:7,interaction:'tap'},
  assets:[{id:'runner',name:'Runner',role:'player',color:'#647fa9',x:0,z:2},{id:'source',name:'Rack',role:'source',color:'#ccaa69',x:-2,z:-1},
    {id:'dock',name:'Delivery',role:'delivery',color:'#44aa77',x:3,z:1}]};
test('delivery loop respects capacity, final partial load, total payout and completion',()=>{
  let p=initialProgress();
  const act=role=>{p=interactProgress(p,role,spec.runtime)};
  act('delivery');act('source');act('source');act('source');assert.equal(p.carried,2);
  act('delivery');assert.deepEqual(p,{carried:0,delivered:2,coins:14,complete:false});
  act('source');act('source');assert.equal(p.carried,1);act('delivery');act('source');
  assert.deepEqual(p,{carried:0,delivered:3,coins:21,complete:true});
});
test('Cocos ZIP contains authored models, coherent references and the exact source configuration',()=>{
  const zip=unzipSync(buildProjectZip(spec)), read=name=>JSON.parse(strFromU8(zip[name]));
  assert.deepEqual(read('assets/config/game.json'),spec);
  const scene=read('assets/scenes/Workshop.scene'), metaFiles=Object.keys(zip).filter(k=>k.endsWith('.meta'));
  const assetIds=new Set(metaFiles.map(k=>read(k).uuid));
  const external=new Set(['1263d74c-8167-4928-91a6-4e2672411f47','c8f66d17-351a-48da-a12c-0212d28575c4']);
  function check(o) {
    if(!o||typeof o!=='object')return;
    if('__id__' in o)assert.ok(Number.isInteger(o.__id__)&&scene[o.__id__]);
    if('__uuid__' in o)assert.ok(assetIds.has(o.__uuid__)||external.has(o.__uuid__.split('@')[0]));
    Object.values(o).forEach(check);
  }
  check(scene);
  const controller=scene.find(n=>Array.isArray(n.sources)&&Array.isArray(n.deliveries));
  assert.ok(controller&&controller.__type__.length===23);
  const id=read('assets/scripts/WorkshopController.ts.meta').uuid.replaceAll('-','');
  let decoded=controller.__type__.slice(0,5),tail=controller.__type__.slice(5);
  const digits='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for(let i=0;i<tail.length;i+=2)decoded+=(digits.indexOf(tail[i])*64+digits.indexOf(tail[i+1])).toString(16).padStart(3,'0');
  assert.equal(decoded,id);
  const source=scene[controller.sources[0].__id__];assert.equal(source._name,'Rack');assert.equal(source._lpos.x,-2);assert.ok(source._children.length>3);
  assert.equal(scene[controller.deliveries[0].__id__]._name,'Delivery');
  assert.equal(scene[controller.player.__id__]._name,'Runner');
  assert.equal(read('settings/v2/packages/builder.json').common.startScene,read('assets/scenes/Workshop.scene.meta').uuid);
  for(const k of Object.keys(zip).filter(k=>k.endsWith('.mtl')))check(read(k));
  const updated=structuredClone(spec);updated.assets[1].x=4;
  const edited=JSON.parse(strFromU8(buildProjectFiles(updated)['assets/scenes/Workshop.scene'])).find(n=>n._id===source._id);
  assert.equal(edited._lpos.x,4);
});
test('engine export rejects ambiguous role or broken coordinates before writing a ZIP',()=>{
  assert.throws(()=>buildProjectZip({...spec,assets:spec.assets.slice(1)}));
  assert.throws(()=>buildProjectZip({...spec,assets:spec.assets.map(a=>({...a,x:Infinity}))}));
});
