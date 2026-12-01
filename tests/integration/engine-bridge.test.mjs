import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { probeEditors, syncToEngine } from '../../capabilities/mcp/client/engine-bridge.mjs';
import {engineScene} from '../../capabilities/mcp/client/scene-projection.mjs';
import { replaceAppearance } from '../../capabilities/tools/scene/tools.mjs';
import { createStudio } from '../../apps/api/server.mjs';

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return 'http://127.0.0.1:' + server.address().port;
}

// A real Streamable HTTP peer, with no engine, external services or credentials.
async function mockAdapter(t, options = {}) {
  const state = { calls: [], tools: ['irrelevant_tool', 'art_apply_scene'], streamClosed: false, streamExpired: false, ...options };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const msg = JSON.parse(Buffer.concat(chunks));
    state.calls.push({verb:req.method, headers:req.headers, ...msg});
    if (state.rejectAuth) { res.writeHead(401).end(); return; }
    if (msg.method === 'notifications/initialized') {res.writeHead(202).end();return;}
    let result;
    if (msg.method === 'initialize') {
      result = { protocolVersion:'2025-06-18', capabilities:{tools:{}}, serverInfo:{name:state.bridgeName || 'mock',version:'1'} };
      res.setHeader('mcp-session-id','session-A');
    } else if (msg.method === 'tools/list') {
      result = { tools: state.tools.map(name => ({name, inputSchema:{type:'object'}})) };
    } else if (msg.method === 'tools/call') {
      const args = msg.params.arguments;
      const receipt = {projectId:args.projectId, sceneVersion:args.sceneVersion, engineVersion:'rev-7', scenePath:'assets/厨房.scene'};
      result = state.reply ? state.reply(receipt) : {structuredContent:receipt};
    } else {
      res.writeHead(404).end();
      return;
    }
    const reply = {jsonrpc:'2.0', id:msg.id, result};
    if (msg.method !== 'tools/call' || !state.stream) {
      res.writeHead(200, {'content-type':'application/json'}).end(JSON.stringify(reply));
      return;
    }
    res.writeHead(200, {'content-type':'text/event-stream; charset=utf-8'});
    if (state.stream === 'oversize') { res.end('data:' + 'x'.repeat(2*1024*1024));return; }
    if (state.stream === 'flood') { res.end(':keepalive\n\n'.repeat(513));return; }
    const fuse = setTimeout(() => {state.streamExpired=true;res.end();}, 3000);
    res.once('close', () => {clearTimeout(fuse);state.streamClosed=true;});
    // Include comments, progress, a server request with the same ID and a foreign response.
    res.write(': keepalive\r\n\r\n');
    res.write('event: message\ndata: ' + JSON.stringify({jsonrpc:'2.0',method:'notifications/progress',params:{}}) + '\n\n');
    res.write('data: ' + JSON.stringify({jsonrpc:'2.0',id:msg.id,method:'roots/list',params:{}}) + '\n\n');
    res.write('data: ' + JSON.stringify({jsonrpc:'2.0',id:msg.id+9,result:{}}) + '\r\n\r\n');
    // Split a Chinese UTF-8 character and CRLF between chunks.
    const bytes = Buffer.from('event: message\r\ndata: ' + JSON.stringify([reply]) + '\r\n\r\n');
    const mid = bytes.indexOf(Buffer.from('厨')) + 1;
    res.write(bytes.subarray(0,mid));
    await delay(3);
    res.write(bytes.subarray(mid,-1));
    await delay(3);
    if (!res.destroyed) res.write(bytes.subarray(-1));
    // Deliberately do not close the stream after the matching response.
  });
  state.url = await listen(server);
  t.after(async () => {
    const closing = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    await closing;
  });
  return state;
}

test('a Unity project uses its own endpoint and refuses a Cocos bridge before writing', async t => {
  const cocos = await mockAdapter(t, { bridgeName:'studio-scene-bridge' });
  const wrongUnityEndpoint = await mockAdapter(t, { bridgeName:'studio-scene-bridge' });
  const project = { id:'engine-selection', engine:'unity' };
  await assert.rejects(syncToEngine({
    environment:{ STUDIO_ENGINE_MCP_URL:cocos.url, STUDIO_UNITY_MCP_URL:wrongUnityEndpoint.url },
    project, repo:{},
  }), { status:409 });
  assert.equal(cocos.calls.length, 0);
  assert.deepEqual(wrongUnityEndpoint.calls.map(call => call.method), ['initialize']);
});

test('default editor endpoints verify the expected peer, protect shared credentials and only sync on request', async t => {
  const cocos = await mockAdapter(t, { bridgeName: 'studio-scene-bridge' });
  const unity = await mockAdapter(t, { bridgeName: 'unity-studio-bridge' });
  const peers = new Map([
    ['http://127.0.0.1:4396/mcp', cocos.url],
    ['http://127.0.0.1:4397/mcp', unity.url],
  ]);
  const fetchPeer = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => fetchPeer(peers.get(String(url)) || url, options));
  const environment = { STUDIO_ENGINE_MCP_KEY: 'shared-remote-key', STUDIO_UNITY_MCP_KEY: 'unity-only' };
  const status = await probeEditors(environment);
  for (const [engine, peer] of Object.entries({cocos, unity})) {
    assert.deepEqual(status[engine], { configured: true, explicit: false, connected: true });
    assert.deepEqual(peer.calls.map(c => c.method), ['initialize', 'notifications/initialized', 'tools/list']);
  }
  assert.ok(cocos.calls.every(c => !c.headers.authorization));
  assert.ok(unity.calls.every(c => c.headers.authorization === 'Bearer unity-only'));
  const project = { id: 'manual', engine: 'unity', scene: { version: 1, objects: [] }};
  assert.equal((await syncToEngine({ environment, project, repo: {} })).sceneVersion, 1);
  assert.equal(unity.calls.at(-1).params.name, 'art_apply_scene');
  cocos.bridgeName = 'unrelated-service';
  unity.bridgeName = 'studio-scene-bridge';
  assert.deepEqual(Object.values(await probeEditors(environment)).map(e => e.connected), [false, false]);
  assert.equal(cocos.calls.at(-1).method, 'initialize');
  assert.equal(unity.calls.at(-1).method, 'initialize');
  const configured = { ...environment, STUDIO_COCOS_MCP_URL: cocos.url };
  cocos.rejectAuth = true;
  const denied = await probeEditors(configured);
  assert.equal(denied.cocos.explicit, true);
  assert.equal(denied.cocos.connected, false);
  assert.match(denied.cocos.detail, /401/);
  assert.equal(cocos.calls.at(-1).headers.authorization, 'Bearer shared-remote-key');
});

test('only explicit engine-sync writes a scene and saves a matching receipt', async t => {
  const mock = await mockAdapter(t);
  const directory = await mkdtemp(join(tmpdir(), 'studio-engine-sync-'));
  const app = createStudio({directory,env:{STUDIO_ENGINE_MCP_URL:mock.url,STUDIO_ENGINE_MCP_KEY:'test-only'}});
  const base = await listen(app.server);
  t.after(async () => { await app.close(); await rm(directory,{recursive:true,force:true}); });
  async function call(path, method = 'GET', input) {
    const res = await fetch(base+path,{method,headers:{'content-type':'application/json'},
      ...(input !== undefined ? {body:JSON.stringify(input)} : {})});
    return {status:res.status,data:await res.json()};
  }
  assert.equal((await call('/api/status')).data.integrations.engine,true);
  assert.deepEqual(mock.calls.splice(0).map(c => c.method), ['initialize', 'notifications/initialized', 'tools/list']);
  let p = (await call('/api/projects','POST',{title:'展示区',brief:'放一个柜台。'})).data;
  const path = '/api/projects/' + p.id;
  await call(path + '/start','POST',{});
  for (let i=0;i<500 && p.status!=='review';i++) {
    await delay(20);
    p = (await call(path)).data;
  }
  assert.equal(p.status,'review');
  assert.equal((await call(path + '/engine-sync','POST',{version:p.scene.version-1})).status,409);
  assert.equal(mock.calls.length,0);
  const sync = await call(path+'/engine-sync','POST',{version:p.scene.version});
  assert.equal(sync.status,200,JSON.stringify(sync.data));
  assert.deepEqual(sync.data.engineReceipt,{engineVersion:'rev-7',sceneVersion:p.scene.version,scenePath:'assets/厨房.scene'});
  assert.deepEqual(mock.calls.map(c=>c.method),['initialize','notifications/initialized','tools/list','tools/call']);
  assert.equal(mock.calls[0].params.protocolVersion,'2025-03-26');
  assert.equal(mock.calls[1].id,undefined);
  for (const call of mock.calls) {
    assert.equal(call.verb,'POST');
    assert.equal(call.headers.authorization,'Bearer test-only');
  }
  for (const call of mock.calls.slice(1)) {
    assert.equal(call.headers['mcp-session-id'],'session-A');
    assert.equal(call.headers['mcp-protocol-version'],'2025-06-18');
  }
  const args = mock.calls[3].params.arguments;
  assert.equal(mock.calls[3].params.name,'art_apply_scene');
  assert.equal(args.expectedEngineVersion,null);
  assert.equal(args.projectId,p.id);
  assert.deepEqual(args.scene,engineScene(p.scene));
  assert.ok(args.scene.objects.every(o => !('assetCard' in o)));
  for (const o of args.scene.objects.filter(o => o.modelMount)) assert.ok(args.models[o.modelUrl]);
  assert.ok(Object.values(args.models)[0].length>0);
  mock.reply = r => ({content:[{type:'text',text:JSON.stringify({...r,sceneVersion:r.sceneVersion-1})}]});
  assert.equal((await call(path+'/engine-sync','POST',{version:p.scene.version})).status,502);
  assert.equal(mock.calls.at(-1).params.arguments.expectedEngineVersion,'rev-7');
  assert.deepEqual((await call(path)).data.engineReceipt,sync.data.engineReceipt);
});

test('sync retains the saved engine revision when placement advances and can send the latest scene', async t => {
  const mock = await mockAdapter(t);
  const directory = await mkdtemp(join(tmpdir(), 'studio-sync-placement-'));
  const app = createStudio({ directory, env: { STUDIO_ENGINE_MCP_URL: mock.url } });
  const base = await listen(app.server);
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const { id } = app.harness.create({ title: '展示区', brief: '放一个柜台。' });
  app.harness.start(id);
  for (let i = 0; i < 500 && app.repo.get(id).status !== 'review'; i++) await delay(20);
  assert.equal(app.repo.get(id).status, 'review');
  const { scene } = app.repo.get(id);
  const sync = (version) => fetch(base + '/api/projects/' + id + '/engine-sync', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ version }),
  });
  // Finish a local asset placement after the engine receives the old scene and before it replies.
  mock.reply = (receipt) => {
    app.repo.change(id, p => {
      const slot = p.scene.objects[0];
      p.scene = replaceAppearance(p.scene, slot.assetKey, { modelUrl: slot.modelUrl, assetVersion: 'counter@2' }, p.scene.version);
    });
    return { structuredContent: receipt };
  };
  const first = await sync(scene.version);
  const firstBody = await first.json();
  assert.equal(first.status, 409, JSON.stringify(firstBody));
  assert.match(firstBody.error, /同步最新场景/);
  const changed = app.repo.get(id);
  assert.equal(changed.scene.version, scene.version + 1);
  assert.equal(changed.scene.objects[0].assetVersion, 'counter@2');
  assert.equal(changed.engineReceipt?.sceneVersion, scene.version);
  assert.equal(changed.engineReceipt.engineVersion, 'rev-7');
  mock.reply = (r) => ({ structuredContent: { ...r, engineVersion: 'rev-8' } });
  const retry = await sync(changed.scene.version);
  const saved = await retry.json();
  assert.equal(retry.status, 200, JSON.stringify(saved));
  assert.equal(mock.calls.at(-1).params.arguments.expectedEngineVersion, 'rev-7');
  assert.equal(saved.engineReceipt.sceneVersion, changed.scene.version);
  assert.equal(saved.engineReceipt.engineVersion, 'rev-8');
});

const project = {id:'p1',scene:{version:4,objects:[{modelUrl:'/files/a'},{modelUrl:'/files/a'}]}};
function perform(mock,repo = {file(){return {bytes:Buffer.from('fixture')};}}) {
  return syncToEngine({environment:{STUDIO_ENGINE_MCP_URL:mock.url},project,repo});
}

test('long-lived SSE returns a matched batched response immediately and releases the HTTP connection', async t => {
  const mock = await mockAdapter(t,{stream:'hold-open',reply:receipt=>({content:[{type:'text',text:JSON.stringify(receipt)}]})});
  let reads = 0;
  const result = await perform(mock,{file(){reads++;return {bytes:Buffer.from('fixture')};}});
  assert.equal(reads,1);
  assert.equal(result.scenePath,'assets/厨房.scene');
  for (let i=0;i<50 && !mock.streamClosed;i++) await delay(10);
  assert.equal(mock.streamClosed,true);
  assert.equal(mock.streamExpired,false,'client waited for the server to close the SSE connection');
});

test('missing allowed tool prevents asset reads and engine writes', async t => {
  const mock = await mockAdapter(t,{tools:['create-scene','arbitrary_tool']});
  await assert.rejects(perform(mock,{file(){assert.fail('should never read files');}}),{status:409});
  assert.equal(mock.calls.some(c=>c.method==='tools/call'),false);
});

test('refuses invalid receipts and bounds incomplete or excessive SSE events', async t => {
  const mock = await mockAdapter(t);
  for (const reply of [r=>({structuredContent:{...r,projectId:'other'}}),r=>({structuredContent:{...r,scenePath:{}}}),
    r=>({structuredContent:{...r,engineVersion:''}}),()=>({isError:true}),()=>({content:[{type:'text',text:'broken JSON'}]})]) {
    mock.reply=reply;
    await assert.rejects(perform(mock),{status:502});
  }
  for (const stream of ['oversize','flood']) {
    mock.stream=stream;
    await assert.rejects(perform(mock),{status:502});
  }
});
