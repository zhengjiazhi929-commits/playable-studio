import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createStudio } from '../../apps/api/server.mjs';

const brief = '做一个烘焙厨房试玩，柜台、烤箱、展示架各一个。玩家点柜台拿面团，点烤箱放入，烤好后上架到展示架。烤箱门要能单独打开。柜台放左边，烤箱放右边，镜头要看清炉门。';
async function fixture(t, search, env = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'spec-gate-'));
  const app = createStudio({ directory, env, search });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const api = async (route, method = 'GET', body, status = 200) => {
    const res = await fetch(base + route, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await res.json();
    assert.equal(res.status, status, JSON.stringify(data));
    return data;
  };
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  return { ...app, api };
}
const editableRow = ({ id, name, kind, instances, parts, description, reusePolicy }) =>
  ({ id, name, kind, instances, parts, description, reusePolicy });

test('首轮仅保存规格与实际检索结果，四项可修改；确认后采用同一版本派工', async t => {
  const lookups = [];
  let f;
  f = await fixture(t, { find: async (_, options) => {
    lookups.push(options.name);
    return { method: 'test', assets: options.name === '柜台' ?
      [{ ...f.repo.cards().find(c => c.id === 'sample-counter'), exact: false, score: 0.7 }] : [] };
  } });
  const project = await f.api('/api/projects', 'POST', { title: '厨房', brief }, 201);
  const path = '/api/projects/' + project.id;
  const post = (op, input, status) => f.api(path + '/' + op, 'POST', input, status);
  let p = await post('plan', {});
  assert.equal(p.status, 'draft');
  assert.equal(p.scene, null);
  assert.deepEqual(p.tasks, []);
  assert.deepEqual(p.artifacts, []);
  assert.deepEqual(lookups, ['柜台','烤箱','展示架']);
  assert.deepEqual(p.spec.rules, ['玩家点柜台拿面团', '点烤箱放入', '烤好后上架到展示架']);
  assert.equal(p.spec.summary, p.spec.rules.join('，'));
  assert.ok(p.spec.sceneNotes.includes('镜头要看清炉门'));
  assert.ok(p.spec.acceptance.includes('烤箱门要能单独打开'));
  assert.equal((await post('plan', {})).plannedAt, p.plannedAt);
  assert.equal(lookups.length, 3);
  assert.equal(p.conversation[0].content, brief);
  assert.equal(p.spec.assets[0].match.status, 'review');
  p = await post('matches', { assetKey: 'counter', assetId: 'sample-counter', version: 1 });
  assert.equal(p.spec.assets[0].match.status, 'reuse');
  assert.ok(p.spec.assets[0].match.manual);
  async function edit(section, values, version = p.spec.revision, status = 200) {
    return f.api(path + '/spec', 'PATCH', { section, values, version }, status);
  }
  p = await edit('layout', ['柜台靠左', '烤箱靠右']);
  assert.ok(p.spec.sceneItems.find(item => item.assetKey === 'oven').layoutNotes.includes('烤箱靠右'));
  p = await edit('rules', ['交付成品后加分']);
  p = await edit('acceptance', ['烤箱可以打开']);
  assert.ok(p.spec.sceneItems.find(item => item.assetKey === 'oven').acceptance.includes('烤箱可以打开'));
  await edit('layout', ['过期'], 1, 409);
  p = await edit('assets', p.spec.assets.map(a => ({ ...editableRow(a), instances: a.id === 'counter' ? 2 : a.instances })));
  assert.deepEqual(p.spec.sceneItems[0].instanceIds, ['counter--1','counter--2']);
  assert.deepEqual(lookups, ['柜台','烤箱','展示架']);
  assert.ok(p.spec.assets[0].match.manual);
  const confirmed = p.spec;
  p = await post('start', {});
  assert.deepEqual(p.spec, confirmed);
  assert.equal(p.tasks.find(t => t.key === 'parse').status, 'done');
  assert.equal(p.tasks.find(t => t.key === 'match:counter').status, 'done');
  assert.ok(p.tasks.find(t => t.key === 'place:counter'));
  const reuse = await post('conversation', { target:'model', assetKey:'counter', version:1, text:'修正柜台模型的转轴' });
  assert.match(reuse.conversation.at(-1).content, /复用模型/);
  await edit('rules', ['不能再编辑'], confirmed.revision, 409);
});

test('限定消息对象时，跨分类的指令会要求重新选择，并保持规格和制作状态', async t => {
  const { api } = await fixture(t, { find: async () => ({ assets: [] }) });
  const p = await api('/api/projects', 'POST', { title:'厨房', brief }, 201);
  const post = (op, input) => api('/api/projects/' + p.id + '/' + op, 'POST', input);
  const planned = await post('plan', {});
  for (const [target, text, assetKey] of [
    ['rules', '把烤箱的数量改成2个'], ['layout', '添加验收标准：炉门应能开启'],
    ['acceptance', '请把烤箱往右挪一点'], ['assets', '暂停地编'], ['scene', '开始制作'],
    ['assets', '把烤箱的数量改成2个', 'counter'],
  ]) {
    const current = await post('conversation', { target, text, assetKey });
    assert.match(current.conversation.at(-1).content, /切换|重新选择/);
    assert.deepEqual(current.spec, planned.spec);
    assert.deepEqual(current.tasks, []);
    assert.equal(current.status, 'draft');
    assert.deepEqual(current.sceneFeedback, planned.sceneFeedback);
    assert.deepEqual(current.sceneControl, planned.sceneControl);
  }
});

test('全局对话以选中的新做模型版本提交返工，已采用模型也能返修，重发只排一次', async t => {
  const { api, repo } = await fixture(t, { find: async () => ({ assets: [] }) });
  const p = await api('/api/projects', 'POST', { title:'炉门', brief:'做一台烤箱，炉门应能单独打开。' }, 201);
  const path = '/api/projects/' + p.id;
  const post = (op, input) => api(path + '/' + op, 'POST', input);
  const base = { target:'model', assetKey:'oven', text:'修正炉门模型的转轴' };
  const send = (requestId, options) => post('conversation', { ...base, requestId, ...options });
  async function pending(version) {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const current = repo.get(p.id);
      const a = current.spec.assets[0];
      if (a.modelCandidate?.status === 'pending' && a.modelCandidate.version === version) return current;
      await delay(10);
    }
    assert.fail('没有生成候选 v' + version);
  }
  await post('plan', {});
  assert.match((await send('draft', {})).conversation.at(-1).content, /尚未开始制作/);
  await post('start', {});
  await pending(1);
  assert.match((await send('missing', {})).conversation.at(-1).content, /重新选择.*v1/);
  assert.match((await send('stale', { version:2 })).conversation.at(-1).content, /重新选择.*v1/);
  const handle = { version:1, fromStage:'model', text:'把炉门把手加粗' };
  const first = await send('round1', handle);
  assert.match(first.conversation.at(-1).content, /已提交烤箱 v1/);
  assert.equal(first.spec.assets[0].modelReviewHistory.length, 1);
  assert.equal(first.spec.assets[0].modelReviewHistory[0].fromStage, 'model');
  assert.equal(first.spec.assets[0].modelReviewHistory[0].diagnosis.source, 'artist');
  assert.equal(first.spec.assets[0].modelReviewHistory[0].feedback, handle.text);
  await pending(2);
  const duplicate = await send('round1', handle);
  await api(path + '/conversation', 'POST', { ...base, ...handle, requestId:'round1', fromStage:'concept' }, 409);
  assert.equal(duplicate.spec.assets[0].modelReviewHistory.length, 1);
  assert.equal(duplicate.conversation.filter(row => row.replyTo === 'round1').length, 1);
  await post('model-review', { assetKey:'oven', version:2, decision:'approve' });
  const unclear = await send('unclear', { version:2, text:'把手不好看' });
  assert.match(unclear.conversation.at(-1).content, /问题最早出现在哪一步/);
  assert.ok(!unclear.spec.assets[0].productionPaused);
  assert.equal(unclear.spec.assets[0].modelCandidate.status, 'approved');
  const again = await send('approved', { version:2, fromStage:'concept', text:'把炉门把手加粗' });
  assert.match(again.conversation.at(-1).content, /已提交烤箱 v2/);
  assert.equal(again.spec.assets[0].modelReviewHistory.at(-1).fromStage, 'concept');
  assert.ok(!again.spec.assets[0].productionPaused);
  await pending(3);
  const stated = await send('stated', { version:3, text:'问题在 3D 模型，模型几何太薄，请把门把手加粗' });
  assert.equal(stated.spec.assets[0].modelReviewHistory.at(-1).fromStage, 'model');
  assert.match(stated.conversation.at(-1).content, /已提交烤箱 v3/);
});

test('对话跨主题查询和修改规格，重复发送不会重复执行，未知道具可在草稿中补齐', async t => {
  const { api } = await fixture(t, { find: async () => ({ method: 'empty', assets: [] }) });
  const p = await api('/api/projects', 'POST', { title: '星空跑酷', brief: '玩家双击跳跃，冲过终点。' }, 201);
  const path = '/api/projects/' + p.id;
  const post = (op, input, status) => api(path + '/' + op, 'POST', input, status);
  let draft = await post('plan', {});
  assert.equal(draft.spec.assets.length, 0);
  await post('start', {}, 422);
  draft = await api(path + '/spec', 'PATCH', { version: draft.spec.revision, section: 'assets', values: [{ name:'旗杆',instances:1 }] });
  const instruction = { requestId: 'first-edit', text: '补充玩法规则：碰到旗杆算通关' };
  draft = await post('conversation', instruction);
  assert.equal(draft.spec.rules.at(-1), '碰到旗杆算通关');
  const again = await post('conversation', instruction);
  assert.deepEqual(again.conversation, draft.conversation);
  assert.equal(again.spec.revision, draft.spec.revision);
  await post('conversation', { ...instruction, text: '不同的请求' }, 409);
  draft = await post('conversation', { requestId: 'quantity', text: '把旗杆的数量改成2个' });
  assert.equal(draft.spec.assets[0].instances, 2);
  draft = await post('conversation', { requestId: 'query', text: '有哪些模型？' });
  assert.match(draft.conversation.at(-1).content, /旗杆 × 2/);
  draft = await post('conversation', { requestId: 'query2', text: '是否添加验收标准：攻击所有敌人？' });
  assert.ok(!draft.spec.acceptance.includes('攻击所有敌人？'));
  const stored = await api(path);
  assert.deepEqual(stored.conversation, draft.conversation);
  assert.equal(stored.status, 'draft');
  assert.equal(stored.scene, null);
});

test('公司对话仅提交已校验的草稿修改，读取消息能回答跨视图问题', async t => {
  const replies = [
    { assets: [{ id:'board', name:'木板', kind:'prop', parts:['body'], instances:1 }], rules:['抵达终点即可获胜'] },
    { action:'replace', section:'rules', previous:'抵达终点即可获胜', value:'收集三枚金币后抵达终点即可获胜' },
    { action:'replace', section:'rules', previous:'不存在的原条目', value:'无来源的新条目' },
    { answer:'玩法规则已设定为先收集三枚金币，再抵达终点。' },
  ];
  const gateway = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const packet = JSON.parse(Buffer.concat(parts));
    assert.ok(packet.messages[1].content);
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:JSON.stringify(replies.shift())}}]}));
  });
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => gateway.close(resolve)));
  const env = { STUDIO_MODEL_URL:'http://127.0.0.1:' + gateway.address().port, STUDIO_MODEL_KEY:'test', STUDIO_MODEL:'test' };
  const { api } = await fixture(t, { find: async () => ({ method:'fixture',assets:[] }) }, env);
  const p = await api('/api/projects', 'POST', { title:'闯关', brief:'抵达终点即可获胜。模型需要木板。',mode:'connected' }, 201);
  const post = (op, input) => api('/api/projects/' + p.id + '/' + op, 'POST', input);
  await post('plan', {});
  let answer = await post('conversation', { text:'请把胜利条件改为先收集三枚金币再抵达终点', requestId:'edit' });
  assert.deepEqual(answer.spec.rules, ['收集三枚金币后抵达终点即可获胜']);
  const version = answer.spec.revision;
  answer = await post('conversation', { text:'请修改那个尚未写入的条目', requestId:'absent' });
  assert.match(answer.conversation.at(-1).content, /无法唯一确定/);
  assert.equal(answer.spec.revision, version);
  answer = await post('conversation', { text:'目前获胜条件是什么？', requestId:'question' });
  assert.match(answer.conversation.at(-1).content, /三枚金币/);
  assert.equal(answer.status, 'draft');
  assert.deepEqual(answer.tasks, []);
});
