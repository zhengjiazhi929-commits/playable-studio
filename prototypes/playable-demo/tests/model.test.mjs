import test from 'node:test';
import assert from 'node:assert/strict';
import {newProject,exampleProject,draftFromText,readBriefFile,validateSpec,readProjects,saveProjects} from '../src/model.js';

test('示例的灰盒参数可用，修改草稿保留原试玩',()=>{
  const p=exampleProject();
  assert.deepEqual(validateSpec(p.spec),[]);
  p.spec.runtime.goal=8;
  assert.equal(p.builtSpec.runtime.goal,3);
});
test('本地解析保留上传的摘要，并识别显式数值、取货方式和道具',()=>{
  const brief='咖啡师在咖啡机点击取货，最多携带 4 个，每份奖励 7 枚金币，累计交付 6 份。在收银台交付。';
  const s=draftFromText(brief,'咖啡角');
  assert.deepEqual(validateSpec(s),[]);
  assert.equal(s.summary,brief);
  assert.deepEqual(s.runtime,{goal:6,capacity:4,reward:7,interaction:'tap'});
  assert.deepEqual(s.assets.map(a=>a.name),['咖啡师','咖啡机','收银台']);
});
test('验证不合法布局和计数',()=>{
  const p=newProject('试玩');
  p.spec.assets[1].x=p.spec.assets[2].x;
  p.spec.assets[1].z=p.spec.assets[2].z;
  p.spec.runtime.goal=0;
  assert.equal(validateSpec(p.spec).length,2);
});
test('项目列表可在存储中往返，删除最后一项后保持空列表',()=>{
  const buffer=new Map();
  const store={getItem:k=>buffer.get(k)??null,setItem:(k,v)=>buffer.set(k,v)};
  const projects=readProjects(store); saveProjects(projects,store);
  assert.deepEqual(readProjects(store),projects);
  saveProjects([],store); assert.deepEqual(readProjects(store),[]);
});
test('读取 Markdown 原文并拒绝空文件',async()=>{
  assert.equal(await readBriefFile(new File(['烘焙工坊'], 'brief.md')),'烘焙工坊');
  await assert.rejects(readBriefFile(new File([], 'empty.md')),/为空/);
});
