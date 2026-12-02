import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createSharedDemo } from '../../scripts/share-demo.mjs';

test('访客项目、文件和修改按浏览器隔离，重启后可恢复，禁用付费与编辑器连接', async t => {
  const folder = await mkdtemp(join(tmpdir(),'studio-share-test-'));
  let service, base;
  async function open() {
    service = createSharedDemo(folder);
    await new Promise(resolve=>service.server.listen(0,'127.0.0.1',resolve));
    base='http://127.0.0.1:' + service.server.address().port;
  }
  t.after(async()=>{await service?.close();await rm(folder,{recursive:true,force:true});});
  await open();
  const request = (path,cookie,method='GET',data,extra) => fetch(base + path, {
    method, headers:{ ...(cookie ? {cookie} : {}), ...(data !== undefined ? {'content-type':'application/json'} : {}), ...extra },
    body:data === undefined ? undefined : JSON.stringify(data),
  });
  async function visit() {
    const r=await request('/');
    assert.equal(r.status,200);
    assert.match(await r.text(),/Playable Studio/);
    const header=r.headers.get('set-cookie');
    assert.match(header,/Secure; HttpOnly; SameSite=Lax/);
    return header.split(';')[0];
  }
  const a=await visit(), b=await visit(), status=await request('/api/status');
  assert.notEqual(a,b);
  assert.equal((await status.json()).publicDemo,true);
  assert.deepEqual((await readdir(folder)).filter(x=>/^[a-f0-9]{40}$/.test(x)),[]);
  assert.equal((await request('/api/projects')).status,401);
  assert.equal((await request('/api/projects',a,'POST',{title:'付费',brief:'测试',mode:'connected'})).status,403);
  assert.equal((await request('/api/model-settings',a,'PUT',{})).status,403);
  assert.equal((await request('/api/projects',a,'POST',{title:'跨站',brief:'测试'},{origin:'https://an-unrelated-domain.invalid'})).status,403);
  const created=await request('/api/projects',a,'POST',{title:'访客一的厨房',brief:'玩家点击烤箱，烤好面包后放到柜台。',reference:{name:'样图',dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aUa8AAAAASUVORK5CYII='}});
  assert.equal(created.status,201);
  const p=await created.json(), path='/api/projects/'+p.id;
  assert.equal(p.mode,'local');
  assert.equal(p.engineManaged,false);
  assert.equal((await request(path+'/engine-sync',a,'POST',{})).status,403);
  assert.equal((await request(path+'/scene-agent',a,'POST',{})).status,403);
  assert.equal((await request(path+'/character-rig/lead',a,'POST',{action:'blender'})).status,403);
  assert.equal((await request(path,a)).status,200);
  assert.equal((await request(path,b)).status,404);
  assert.equal((await request(p.references[0].url,b)).status,404);
  assert.equal((await request(p.references[0].url,a)).status,200);
  const planned=await request(path+'/plan',a,'POST',{});
  assert.equal(planned.status,200);
  assert.ok((await planned.json()).spec.assets.length);
  const edited=await request(path+'/spec',a,'PATCH',{section:'rules',values:['玩家领取面包'],version:1});
  assert.equal(edited.status,200);
  assert.deepEqual((await edited.json()).spec.rules,['玩家领取面包']);
  assert.deepEqual((await (await request('/api/projects',b)).json()).projects,[]);
  await service.close();
  service=null;
  await open();
  assert.deepEqual((await (await request(path,a)).json()).spec.rules,['玩家领取面包']);
  assert.equal((await request(path,b)).status,404);
});
