import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { NodeIO, Document } from '@gltf-transform/core';
import { ALL_EXTENSIONS } from '@gltf-transform/extensions';
import { unzipSync } from 'fflate';
import { planScene, patchScene, replaceAppearance, exportScene } from '../../capabilities/tools/scene/tools.mjs';
import { readModel } from '../../capabilities/tools/scene/portable.mjs';

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const input = { assets: [{ id: 'table', name: '餐台', instances: 2 }, { id: 'plate', name: '餐盘' }] };
const binding = { modelUrl: '/files/01.glb', assetVersion: 'v1' };

async function triangle() {
  const doc = new Document();
  const buf = doc.createBuffer();
  const pos = doc.createAccessor().setBuffer(buf).setType('VEC3').setArray(new Float32Array([0,0,0, 1,0,0, 0,1,0]));
  const mat = doc.createMaterial('红釉').setBaseColorFactor([1,0.2,0.3,1]);
  const mesh = doc.createMesh('瓷盘').addPrimitive(doc.createPrimitive().setAttribute('POSITION', pos).setMaterial(mat));
  doc.createScene('模型').addChild(doc.createNode('模型组件').setMesh(mesh));
  return Buffer.from(await io.writeBinary(doc));
}

function modifyJson(bytes, modify) {
  const end = 20 + bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.toString('utf8', 20, end));
  modify(json);
  const data = Buffer.from(JSON.stringify(json));
  const chunk = Buffer.alloc(Math.ceil(data.length / 4) * 4, 0x20);
  data.copy(chunk);
  const out = Buffer.concat([bytes.subarray(0, 20), chunk, bytes.subarray(end)]);
  out.writeUInt32LE(out.byteLength, 8);
  out.writeUInt32LE(chunk.byteLength, 12);
  return out;
}

test('stable slot IDs, bounded counts, and repeated assets', () => {
  const scene = planScene(input);
  assert.deepEqual(scene.objects.map(o => o.id), ['table--1','table--2','plate--1']);
  assert.notEqual(scene.objects[0].x, scene.objects[1].x);
  assert.deepEqual(scene, planScene(input));
  assert.throws(() => planScene({ assets: [{id:'a',instances:97}] }));
  assert.throws(() => planScene({ assets: [{id:'a'},{id:'a'}] }));
  assert.throws(() => planScene({assets:[{id:'a',x:'3'}]}));
});

test('appearance changes preserve individual artist edits, IDs and anchors; stale and invalid batches stay atomic', () => {
  const original = planScene(input);
  const scene = patchScene(original, 1, [{id:'table--2',x:4,z:3,rotation:-45}]);
  const output = replaceAppearance(scene, 'table', binding, 2);
  assert.equal(original.version, 1);
  assert.equal(output.version, 3);
  assert.deepEqual([output.objects[1].x, output.objects[1].z, output.objects[1].rotation], [4,3,315]);
  assert.deepEqual(output.objects[1].anchors, original.objects[1].anchors);
  assert.deepEqual(output.objects.map(o=>o.modelUrl), [binding.modelUrl, binding.modelUrl, null]);
  assert.equal(replaceAppearance(output, 'table', binding, 3), output);
  assert.equal(patchScene(output, 3, [{id:'table--2',rotation:-45}]), output);
  assert.throws(() => replaceAppearance(output, 'table', binding, 1), {code:'SCENE_VERSION_CONFLICT', status:409});
  assert.throws(() => patchScene(output, 1, [{id:'table--1',x:3}]), {status:409});
  assert.throws(() => patchScene(scene, 2, [{id:'table--2',x:-9}, {id:'unknown',x:0}]));
  assert.throws(() => patchScene(scene, 2, [{id:'table--1',modelUrl:'https://x'}]));
  assert.throws(() => replaceAppearance(scene, 'table', {...binding,modelUrl:'file:///tmp/model'},2));
  assert.equal(scene.objects[1].x,4);
});

test('export embeds one original per model, native scene references and independently editable GLB with shared geometry', async () => {
  const original = await triangle();
  const scene = replaceAppearance(planScene(input), 'table', binding, 1);
  let reads = 0;
  const zip = unzipSync(await exportScene({scene, title:'厨房', loadModel:url => {
    assert.equal(url,binding.modelUrl); reads++; return original;
  }}));
  assert.equal(reads,1);
  const bridgePath = 'extensions/studio-scene-bridge/';
  const bridge = JSON.parse(Buffer.from(zip[bridgePath + 'package.json']));
  assert.equal(bridge.name, 'studio-scene-bridge');
  assert.ok(zip[bridgePath + bridge.main.slice(2)]);
  assert.ok(zip[bridgePath + bridge.contributions.scene.script.slice(2)]);
  const files = Object.keys(zip).filter(path => path.startsWith('assets/models/'));
  assert.equal(files.length,1);
  assert.deepEqual(Buffer.from(zip[files[0]]),original);
  const manifest = JSON.parse(Buffer.from(zip['studio-export.json']));
  assert.equal(manifest.objects[0].file, files[0]);
  assert.equal(manifest.objects[2].file,null);
  const native = JSON.parse(Buffer.from(zip['assets/scenes/Studio.scene']));
  function check(value) {
    if (Array.isArray(value)) return value.forEach(check);
    if (!value || typeof value !== 'object') return;
    if ('__id__' in value) assert.ok(native[value.__id__]);
    Object.values(value).forEach(check);
  }
  check(native);
  assert.ok(native.find(v=>v.__type__ === 'cc.Camera'));
  assert.ok(native.find(v=>v.__type__ === 'cc.DirectionalLight'));
  assert.equal(native.filter(v=>v.__type__ === 'cc.MeshRenderer').length,3);
  for(const entry of manifest.objects) assert.ok(native.some(v=>v._id === entry.slot));
  const delivered = await io.readBinary(zip['整场景.glb']);
  const nodes = delivered.getRoot().listNodes();
  const modelNodes = nodes.filter(n => n.getName() === '模型组件');
  assert.equal(modelNodes.length,2);
  assert.equal(modelNodes[0].getMesh(),modelNodes[1].getMesh());
  assert.equal(modelNodes[0].getMesh().listPrimitives()[0].getMaterial().getName(),'红釉');
  assert.equal(nodes.filter(n => n.getName() === 'Interaction').length,3);
  assert.deepEqual(nodes.find(n=>n.getExtras().slotId==='table--2').getTranslation(),
    [scene.objects[1].x,0,scene.objects[1].z]);
  assert.equal(delivered.getRoot().listScenes().length,1);
  assert.equal(delivered.getRoot().listCameras().length,1);
  assert.equal(nodes.find(n => n.getName() === 'Placeholder').getMesh().getName(),'Placeholder');
  assert.ok(nodes.find(n=>n.getExtension('KHR_lights_punctual')));

  // Exercise the extension's actual scene method without starting the Cocos editor.
  class FakeNode {
    constructor(name, uuid) {this.name=name; this.uuid=uuid; this.children=[];}
    addChild(n){this.children.push(n);n.parent=this;}
    removeFromParent(){this.parent.children=this.parent.children.filter(n=>n!==this);this.parent=null;}
    getChildByName(name){return this.children.find(n=>n.name===name);}
    destroy(){this.destroyed=true;}
  }
  const project = new FakeNode('Studio',manifest.sceneUuid), stage = new FakeNode('Studio Objects');
  project.addChild(stage);
  const slot = new FakeNode('人工重命名',manifest.objects[0].slot), mount = new FakeNode('Studio Visual');
  stage.addChild(slot); slot.addChild(mount);
  const anchor = new FakeNode('Interaction'), edited = new FakeNode('User geometry');
  slot.addChild(anchor); mount.addChild(edited); mount.addChild(new FakeNode('Placeholder'));
  class Prefab {}
  const context={exports:{},module:{paths:[]},Editor:{App:{path:'/editor'}},require(name) {
    if(name==='node:path')return {join:(...parts)=>parts.join('/')};
    if(name==='cc')return {director:{getScene:()=>project}, Prefab, instantiate:()=>new FakeNode('Instance'),
      assetManager:{loadAny:({uuid},done)=>uuid==='good'?done(null,new Prefab()):done(new Error('bad'))}};
    throw Error('unexpected require');
  }};
  vm.runInNewContext(Buffer.from(zip['extensions/studio-model-binding/scene.cjs']).toString(),context);
  const bind=context.exports.methods.bindModels, args=[{slot:slot.uuid, uuid:'good'}];
  assert.equal(await bind(manifest.sceneUuid,args),1);
  const first=mount.getChildByName('Studio Model');
  assert.ok(first);
  await assert.rejects(bind(manifest.sceneUuid,[...args,{slot:slot.uuid,uuid:'missing'}]));
  assert.equal(mount.getChildByName('Studio Model'), first);
  await bind(manifest.sceneUuid,args);
  assert.equal(mount.children.length,2);
  assert.equal(slot.getChildByName('Interaction'),anchor);
  assert.equal(mount.getChildByName('User geometry'),edited);
  assert.equal(first.destroyed,true);
});

test('rejects external dependencies, oversized accessors, cycles, empty scenes and truncated input', async () => {
  const original=await triangle();
  for (const modify of [
    doc => { doc.images=[{uri:'https://example.test/external.png'}]; },
    doc => { doc.buffers[0].uri='../outside.bin'; },
    doc => { doc.nodes[0].children=[0]; },
    doc => { doc.accessors[0].count=1e10; },
    doc => { doc.nodes[0].mesh=undefined; }
  ]) await assert.rejects(readModel(modifyJson(original,modify)),{code:'INVALID_GLB'});
  await assert.rejects(readModel(original.subarray(0,30)),{code:'INVALID_GLB'});
});

test('graybox layout reserves explicit coordinates before auto-placement and separates repeated slots', () => {
  const scene = planScene({sceneNotes:['烤箱在右侧，柜台在左侧。顶视镜头。'], assets:[
    {id:'fallback',name:'临时陈设',kind:'prop',instances:32},
    {id:'pinned',name:'手动坐标',x:0,z:0},
    {id:'oven',name:'烤箱',kind:'oven',instances:4},{id:'counter',name:'柜台',kind:'counter',instances:3}
  ]});
  const pinned = scene.objects.find(object => object.assetKey==='pinned');
  assert.deepEqual([pinned.x,pinned.z],[0,0]);
  assert.ok(scene.objects.filter(o=>o.assetKey==='oven').every(o=>o.x>0));
  assert.ok(scene.objects.filter(o=>o.assetKey==='counter').every(o=>o.x<0));
  assert.equal(scene.camera.position[0],scene.camera.target[0]);
  for (const [i,a] of scene.objects.entries()) {
    assert.ok(scene.objects.slice(i+1).every(b=>Math.abs(a.x-b.x)>=2.5 || Math.abs(a.z-b.z)>=2.5));
  }
});

test('Cocos 原生场景与 Unity 交付 GLB 均从默认场景隐藏后续阶段资产', async () => {
  const scene = planScene(input);
  scene.initialPhase = 'start';
  Object.assign(scene.objects[1], {initialVisible:false, activePhases:['expanded']});
  for (const engine of ['cocos','unity']) {
    const zip = unzipSync(await exportScene({scene,title:'分层',engine}));
    const manifest = JSON.parse(Buffer.from(zip['studio-export.json']));
    const slot = manifest.objects[1];
    assert.equal(manifest.initialPhase,'start');
    assert.equal(slot.initialVisible,false);
    if (engine === 'cocos') {
      const native = JSON.parse(Buffer.from(zip['assets/scenes/Studio.scene']));
      assert.equal(native.find(node => node._id === slot.slot)._active,false);
    }
    const file = await io.readBinary(zip['整场景.glb']);
    const root = file.getRoot();
    const hidden = root.listNodes().find(node => node.getExtras().slotId === slot.id);
    assert.deepEqual(hidden.getExtras().activePhases,['expanded']);
    assert.ok(!root.getDefaultScene().listChildren().includes(hidden));
    assert.ok(root.listScenes().some(other => other !== root.getDefaultScene() && other.listChildren().includes(hidden)));
  }
});

test('同一阶段冲突支撑、循环支撑和冲突可见性不能进入布局', async () => {
  const {normalizeSceneContract} = await import('../../agents/planning/scene-requirements.mjs');
  const assets = ['a','b','c'].map(id => ({id}));
  const check = rules => normalizeSceneContract({spatial:{phases:[{id:'start'}],rules}},assets);
  const on = (objectId,targetId) => ({type:'on',objectId,targetId});
  assert.throws(() => check([on('a','b'),on('a--1','c')]), /冲突/);
  assert.throws(() => check([on('a','b'),on('b--1','a--1')]), /循环/);
  const hide = {type:'visibility',phase:'start',objectId:'a',visible:false};
  assert.throws(() => check([hide,{...hide,objectId:'a--1',visible:true}]), /冲突/);
  assert.doesNotThrow(() => check([on('a','b'),on('c','b')]));
});
