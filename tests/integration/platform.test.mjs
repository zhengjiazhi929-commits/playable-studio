import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { unzipSync, zipSync, strToU8 } from 'fflate';
import { createStudio } from '../../apps/api/server.mjs';
import { makeReference } from '../../capabilities/tools/model-production/tools.mjs';
import { extractBrief } from '../../capabilities/tools/documents/brief-text.mjs';

async function open(dir, options = {}) {
  const app = createStudio({ directory: dir, env: {}, ...options });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  async function request(path, method = 'GET', body) {
    const result = await fetch(base + path, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = result.headers.get('content-type')?.includes('json')
      ? await result.json()
      : Buffer.from(await result.arrayBuffer());
    return { status: result.status, data };
  }
  return { app, base, request };
}
async function waitFor(read, check) {
  for (let i = 0; i < 600; i++) {
    const v = await read();
    if (check(v)) return v;
    await delay(50);
  }
  throw Error('项目运行超时');
}
const ref = makeReference();
const image = { name: 'reference.png', dataUrl: 'data:image/png;base64,' + ref.bytes.toString('base64') };

test('导入 Word 段落和表格中的需求', () => {
  const xml =
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>烘焙厨房</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>烤箱 &amp; 独立炉门</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>';
  const zip = zipSync({ 'word/document.xml': strToU8(xml) });
  assert.equal(
    extractBrief({
      name: '需求.docx',
      dataUrl: 'data:application/octet-stream;base64,' + Buffer.from(zip).toString('base64'),
    }).text,
    '烘焙厨房\n烤箱 & 独立炉门',
  );
  assert.throws(
    () => extractBrief({ name: '需求.docx', dataUrl: 'data:;base64,SGVsbG8=' }),
    (e) => e.status === 422,
  );
});

test('本地 HTTP 混合资产项目、导入、编辑、验收、导出及重启恢复', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'game-production-test-'));
  let client = await open(dir);
  t.after(async () => {
    await client.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  const req = (...args) => client.request(...args);
  assert.equal((await req('/')).status, 200);
  const library = (await req('/api/library?q=' + encodeURIComponent('柜台'))).data;
  assert.equal(library.assets[0].id, 'sample-counter');
  assert.ok(library.assets[0].exact);
  const file = (await req(library.assets[0].url)).data;
  const upload = {
    name: '桦木台面',
    kind: 'counter',
    tags: ['桦木'],
    parts: ['body'],
    file: { dataUrl: 'data:model/gltf-binary;base64,' + file.toString('base64') },
  };
  const card = (await req('/api/library', 'POST', upload)).data;
  assert.equal(card.source, 'upload');
  assert.equal((await req('/api/library', 'POST', upload)).data.id, card.id);
  assert.equal(
    (
      await req('/api/library', 'POST', {
        ...upload,
        file: { dataUrl: 'data:application/octet-stream;base64,eHl6' },
      })
    ).status,
    422,
  );
  let p = (
    await req('/api/projects', 'POST', { title: '烘焙厨房', brief: '一张柜台，两台烤箱，炉门可独立打开。' })
  ).data;
  const url = '/api/projects/' + p.id;
  const get = async () => (await req(url)).data;
  assert.equal((await req(url + '/start', 'POST', {})).data.status, 'running');
  let inspected = false;
  p = await waitFor(
    async () => {
      const current = await get();
      for (const a of current.spec.assets) {
        if (a.match?.status === 'review')
          assert.equal((await req(url + '/matches', 'POST', { assetKey: a.id, newModel: true })).status, 200);
        if (a.modelCandidate?.status === 'pending') {
          assert.equal((a.output || {}).url, undefined);
          assert.ok(!current.scene?.objects.find((o) => o.assetKey === a.id)?.modelUrl);
          assert.equal(
            (
              await req(url + '/model-review', 'POST', {
                assetKey: a.id,
                version: a.modelCandidate.version,
                decision: 'approve',
              })
            ).status,
            200,
          );
          inspected = true;
        }
      }
      return current;
    },
    (current) => current.status === 'review' || current.tasks.some((t) => t.status === 'failed'),
  );
  assert.ok(inspected, '新做烤箱需要模型人工把关');
  assert.equal(p.status, 'review', JSON.stringify(p.tasks.filter((t) => t.error)));
  assert.equal(p.spec.assets.find((a) => a.id === 'counter').match.status, 'reuse');
  assert.equal(p.spec.assets.find((a) => a.id === 'oven').match.status, 'new');
  assert.equal(p.scene.objects.length, 3);
  assert.equal(p.tasks.find((t) => t.op === 'layout').deps[0], 'parse');
  assert.ok(!p.tasks.some(t => t.op === 'segment'));
  assert.deepEqual(p.tasks.find(t => t.key === 'model:oven').deps, ['concept:oven']);
  const target = p.scene.objects.find((o) => o.assetKey === 'oven'),
    v = p.scene.version;
  const patch = { version: v, changes: [{ id: target.id, x: 4, z: 2, rotation: 57 }] };
  p = (await req(url + '/scene', 'PATCH', patch)).data;
  assert.equal((await req(url + '/scene', 'PATCH', patch)).status, 409);
  const latest = p.scene.objects.find((o) => o.id === target.id);
  assert.equal(latest.rotation, 57);
  assert.deepEqual(latest.anchors, target.anchors);
  assert.equal((await req(url + '/approve', 'POST', { version: p.scene.version })).status, 422);
  assert.equal((await req(url + '/witness', 'POST', { version: v, image })).status, 409);
  const witness = await req(url + '/witness', 'POST', { version: p.scene.version, image, source: 'upload' });
  assert.equal(witness.status, 200);
  assert.equal((await req(url + '/approve', 'POST', { version: p.scene.version })).data.status, 'complete');
  const proof = (await req(url + '/approvals')).data.approvals[0];
  assert.equal(proof.sceneVersion, p.scene.version);
  assert.equal((await req(proof.witness.url)).status, 200);
  const adopted = (
    await req(url + '/scene', 'PATCH', {
      version: p.scene.version,
      changes: [{ id: target.id, x: 5 }],
      adopt: true,
      image,
      source: 'upload',
    })
  ).data;
  assert.equal(adopted.status, 'complete');
  assert.equal((await req(url + '/approvals')).data.approvals.length, 2);
  const zip = await req(url + '/export');
  assert.equal(zip.status, 200);
  const entries = Object.keys(unzipSync(zip.data));
  assert.ok(entries.some((n) => n.endsWith('.scene')));
  assert.ok(entries.some((n) => n.endsWith('.glb')));
  await client.app.close();
  client = await open(dir);
  p = await get();
  assert.equal(p.status, 'complete');
  assert.deepEqual(p.scene.objects.find((o) => o.id === target.id).anchors, target.anchors);
  // Exercise the offline editor path even if a real editor is open on the workstation.
  const fetchLocalApi = globalThis.fetch, editorRequests = [];
  t.mock.method(globalThis, 'fetch', (address, options) => {
    if (new URL(address).origin === client.base) return fetchLocalApi(address, options);
    editorRequests.push(String(address));
    throw new TypeError('Editor offline');
  });
  const offline = await req(url + '/engine-sync', 'POST', { version: p.scene.version });
  assert.equal(offline.status, 409);
  assert.equal(offline.data.code, 'EDITOR_OFFLINE');
  assert.deepEqual(editorRequests, ['http://127.0.0.1:4396/mcp']);
});
test('公司模式缺少参考图、网关时明确阻塞；本地与公司资产分区', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'game-production-gates-')),
    c = await open(dir);
  t.after(async () => {
    await c.app.close();
    await rm(dir, { recursive: true, force: true });
  });
  let r = await c.request('/api/projects', 'POST', { title: '公司', brief: '烤箱', mode: 'connected' });
  assert.equal((await c.request('/api/projects/' + r.data.id + '/start', 'POST', {})).status, 422);
  r = await c.request('/api/projects', 'POST', {
    title: '公司',
    brief: '烤箱',
    mode: 'connected',
    styleVersion: 'approved-1',
    reference: image,
  });
  assert.equal((await c.request('/api/projects/' + r.data.id + '/start', 'POST', {})).status, 409);
  assert.deepEqual((await c.request('/api/library?mode=connected')).data.assets, []);
  const foreign = await fetch(c.base + '/api/projects', {
    method: 'POST',
    headers: { origin: 'http://other.invalid' },
  });
  assert.equal(foreign.status, 403);
});
