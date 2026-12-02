import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createStudio } from '../../apps/api/server.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'playable-model-settings-'));
  const env = {
    STUDIO_MODEL_SETTINGS_KEY_FILE: join(directory, 'machine-a', 'key'),
    STUDIO_MODEL_URL: 'https://existing.example/v1',
    STUDIO_MODEL_KEY: 'existing-gateway-secret',
    STUDIO_MODEL: 'existing-text',
    STUDIO_SCENE_MODEL: 'existing-scene',
    STUDIO_ART_URL: 'https://media.example',
    STUDIO_ART_KEY: 'existing-art-secret',
  };
  let app, url;
  async function open() {
    if (app) await app.close();
    app = createStudio({ directory: join(directory, 'data'), env });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    url = 'http://127.0.0.1:' + app.server.address().port + '/api/model-settings';
  }
  async function api(payload, headers = {}) {
    const res = await fetch(
      url,
      payload === undefined
        ? {}
        : {
            method: 'PUT',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(payload),
          },
    );
    return { status: res.status, data: await res.json() };
  }
  await open();
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return {
    directory,
    env,
    open,
    api,
    get app() {
      return app;
    },
    get url() {
      return url;
    },
  };
}

const provider = {
  id: 'team',
  name: '团队网关',
  baseUrl: 'https://team.example/v1/',
  apiKey: 'only-on-this-machine',
  concurrency: 4,
};

test('a saved provider can list its models before stage binding, without exposing secrets or following redirects', async t => {
  const f = await fixture(t);
  const requests = [];
  let status = 200, payload = { data: [
    { id: 'model-b', owned_by: 'private' }, { id: 'model-a' }, { id: 'model-b' }, {},
  ] };
  const upstream = createServer((req, res) => {
    requests.push({ path: req.url, method: req.method, key: req.headers.authorization });
    res.writeHead(status, { 'content-type': 'application/json', location: '/redirect-target' });
    res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port + '/gateway/v1/';
  const saved = await f.api({ revision: 0, providers: [{ ...provider, baseUrl }], stages: {} });
  assert.equal(saved.status, 200);
  const catalog = f.url + '/providers/team/models';
  const listed = await fetch(catalog);
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), { models: ['model-b', 'model-a'] });
  assert.deepEqual(requests, [{ path: '/gateway/v1/models', method: 'GET', key: 'Bearer ' + provider.apiKey }]);
  payload = { models: ['image-edit', '  ', 'image-edit'] };
  assert.deepEqual(await (await fetch(catalog)).json(), { models: ['image-edit'] });
  payload = { data: [] };
  assert.deepEqual(await (await fetch(catalog)).json(), { models: [] });
  payload = { error: provider.apiKey };
  for (status of [200, 302, 401, 404, 429]) {
    const error = await fetch(catalog);
    assert.equal(error.status, 502);
    assert.doesNotMatch(await error.text(), /only-on-this-machine|redirect-target/);
  }
  const count = requests.length;
  assert.ok(requests.every(r => r.path === '/gateway/v1/models'));
  assert.equal((await fetch(catalog, { method: 'POST' })).status, 405);
  assert.equal((await fetch(f.url + '/providers/absent/models')).status, 404);
  assert.equal(requests.length, count);
  assert.deepEqual((await f.api()).data, saved.data);
});

test('a bare gateway origin falls back to its same-origin /v1/models only for an absent catalog or HTML website', async t => {
  const f = await fixture(t);
  let first;
  const paths = [];
  const upstream = createServer((req, res) => {
    paths.push(req.url);
    const [status, type, body] = req.url === '/models' ? first : [200, 'application/json', '{"data":[{"id":"working"}]}'];
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port;
  const saved = await f.api({ revision: 0, providers: [{ ...provider, baseUrl }], stages: {} });
  const catalog = f.url + '/providers/team/models';
  for (first of [
    [200, 'text/html; charset=utf-8', '<!doctype html><title>Gateway</title>'],
    [200, 'text/plain', ' <html></html>'],
    [404, 'application/json', '{}'],
    [405, 'text/html', '<html></html>'],
  ]) {
    const response = await fetch(catalog);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { models: ['working'], catalogPath: '/v1/models' });
    assert.deepEqual(paths.splice(0), ['/models', '/v1/models']);
  }
  for (first of [
    [200, 'application/json', 'invalid'],
    [401, 'text/html', '<html></html>'],
    [403, 'application/json', '{}'],
    [429, 'application/json', '{}'],
  ]) {
    assert.equal((await fetch(catalog)).status, 502);
    assert.deepEqual(paths.splice(0), ['/models']);
  }
  assert.deepEqual((await f.api()).data, saved.data);
});

test('catalog fallback survives a restart but is invalidated by denied access or replacement credentials', async t => {
  const f = await fixture(t);
  let status = 200;
  const upstream = createServer((req, res) => {
    if (status === 0) return req.socket.destroy();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'private-model' }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port + '/v1';
  let settings = (await f.api({ revision: 0, providers: [{ ...provider, baseUrl }], stages: {} })).data;
  const read = () => fetch(f.url + '/providers/team/models');
  const models = ['private-model'];
  assert.deepEqual(await (await read()).json(), { models });
  await f.open();
  status = 0;
  const offline = await (await read()).json();
  assert.deepEqual(offline.models, models);
  assert.equal(offline.stale, true);
  assert.ok(Number.isFinite(Date.parse(offline.fetchedAt)));
  status = 503;
  assert.deepEqual(await (await read()).json(), offline);
  for (const denied of [401, 403]) {
    status = denied;
    const rejected = await read();
    assert.equal(rejected.status, 502);
    assert.equal((await rejected.json()).code, 'CATALOG_FORBIDDEN');
    assert.deepEqual((await f.api()).data.cachedCatalogs, {});
    status = 503;
    assert.equal((await read()).status, 502);
    status = 200;
    assert.deepEqual(await (await read()).json(), { models });
  }
  for (const replacement of [{ apiKey: 'new-key' }, { apiKey: 'new-key', baseUrl: baseUrl + '/alternate' }]) {
    settings = (await f.api({ ...settings, providers: [{ ...settings.providers[0], ...replacement }] })).data;
    assert.deepEqual(settings.cachedCatalogs, {});
    status = 503;
    assert.equal((await read()).status, 502);
    status = 200;
    assert.deepEqual(await (await read()).json(), { models });
  }
  assert.ok(Object.values((await f.api()).data.stages).every(stage => stage === null));
  const rows = f.app.repo.db.prepare('SELECT * FROM provider_catalogs').all();
  assert.equal(rows.length, 1);
  assert.doesNotMatch(JSON.stringify(rows), /only-on-this-machine|new-key/);
});

test('settings returns only locally cached public catalog fields for providers whose credentials still work on this machine', async t => {
  const f = await fixture(t);
  const paths = [];
  const upstream = createServer((req, res) => {
    paths.push(req.url);
    if (req.url !== '/v1/models') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":[{"id":"available"}]}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + upstream.address().port;
  const team = { ...provider, baseUrl };
  const saved = (await f.api({ revision: 0, providers: [team, { ...team, id: 'empty' }], stages: {} })).data;
  assert.deepEqual(saved.cachedCatalogs, {});
  assert.deepEqual(paths, []);
  assert.equal((await fetch(f.url + '/providers/team/models')).status, 200);
  const snapshot = (await f.api()).data;
  assert.deepEqual(Object.keys(snapshot.cachedCatalogs), ['team']);
  const cache = snapshot.cachedCatalogs.team;
  assert.ok(Number.isFinite(Date.parse(cache.fetchedAt)));
  assert.deepEqual(cache, { models: ['available'], fetchedAt: cache.fetchedAt, catalogPath: '/v1/models' });
  const { credential_tag } = f.app.repo.db.prepare('SELECT credential_tag FROM provider_catalogs WHERE provider=?').get('team');
  f.app.repo.putProviderCatalog('team', credential_tag, { models: ['known'], partial: true, internal: 'private-field' });
  const afterSave = (await f.api(snapshot)).data;
  const partial = afterSave.cachedCatalogs.team;
  assert.deepEqual(partial, { models: ['known'], partial: true, fetchedAt: partial.fetchedAt });
  assert.doesNotMatch(JSON.stringify(afterSave), /private-field|only-on-this-machine|credential_tag|sealedKey/);
  f.env.STUDIO_MODEL_SETTINGS_KEY_FILE = join(f.directory, 'another-machine', 'key');
  await f.open();
  const migrated = (await f.api()).data;
  assert.equal(migrated.providers[0].hasKey, false);
  assert.deepEqual(migrated.cachedCatalogs, {});
  assert.deepEqual(paths, ['/models', '/v1/models']);
});

test('model input limits default to one and belong to the selected 3D route', async t => {
  const f = await fixture(t);
  f.env.STUDIO_3D_MAX_INPUT_IMAGES = '4';
  assert.equal(f.app.modelSettings.resolve('model').maxInputImages, 4);
  const initial = (await f.api()).data;
  assert.equal(initial.defaults.model.maxInputImages, 4);
  const binding = { providerId: provider.id, model: 'multi-view', maxInputImages: 3 };
  const save = (revision, model) => f.api({ revision, providers: [provider], stages: { ...initial.stages, model } });
  assert.equal((await save(0, { ...binding, maxInputImages: 6 })).status, 400);
  assert.equal((await save(0, { ...binding, maxInputImages: 1.2 })).status, 400);
  assert.equal((await save(0, binding)).status, 200);
  await f.open();
  assert.equal(f.app.modelSettings.resolve('model').maxInputImages, 3);
  assert.equal((await save(1, { providerId: provider.id, model: 'single-view' })).status, 200);
  assert.equal(f.app.modelSettings.resolve('model').maxInputImages, 1);
});

test('five independently persisted stage bindings preserve environment defaults and never return secrets', async (t) => {
  const f = await fixture(t);
  const initial = (await f.api()).data;
  assert.equal(initial.revision, 0);
  assert.deepEqual(Object.keys(initial.stages), [
    'planning',
    'brief',
    'concept',
    'model',
    'scene',
  ]);
  assert.equal(initial.defaults.scene.model, 'existing-scene');
  const stages = Object.fromEntries(
    Object.keys(initial.stages).map((stage) => [stage, { providerId: 'team', model: 'model/' + stage }]),
  );
  const saved = await f.api({ revision: 0, providers: [provider], stages });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.providers[0].hasKey, true);
  assert.doesNotMatch(JSON.stringify(saved.data), /only-on-this-machine|existing-.*-secret|sealedKey|apiKey/);
  assert.doesNotMatch(f.app.repo.modelSettings().state, /only-on-this-machine/);
  if (process.platform !== 'win32')
    assert.equal((await stat(f.env.STUDIO_MODEL_SETTINGS_KEY_FILE)).mode & 0o777, 0o600);
  const legacy = JSON.parse(f.app.repo.modelSettings().state);
  legacy.stages.segment = { providerId: 'team', model: 'obsolete-split' };
  f.app.repo.putModelSettings(saved.data.revision, legacy);
  await f.open();
  assert.equal(Object.hasOwn((await f.api()).data.stages, 'segment'), false);
  for (const stage of Object.keys(stages)) {
    assert.deepEqual(f.app.modelSettings.resolve(stage), {
      providerId: 'team',
      baseUrl: 'https://team.example/v1',
      apiKey: provider.apiKey,
      concurrency: 4,
      configured: true,
      explicit: true,
      model: 'model/' + stage,
      ...(stage === 'model' && { maxInputImages: 1 }),
    });
  }
  assert.equal((await f.api({ ...saved.data, stages: legacy.stages })).status, 400);
  const reverted = await f.api({ ...saved.data, stages: { ...saved.data.stages, brief: null, concept: null } });
  assert.equal(reverted.status, 200);
  assert.equal(Object.hasOwn(JSON.parse(f.app.repo.modelSettings().state).stages, 'segment'), false);
  assert.equal(f.app.modelSettings.resolve('brief').model, 'existing-text');
  assert.equal(f.app.modelSettings.resolve('concept').model, '');
  assert.equal(f.app.modelSettings.resolve('concept').apiKey, f.env.STUDIO_ART_KEY);
  assert.equal(f.app.modelSettings.resolve('model').apiKey, provider.apiKey);
  assert.equal((await f.api(saved.data)).status, 409);
});

test('editing a saved service protects keys, validates input and blocks endpoint replacement during pending media', async (t) => {
  const f = await fixture(t);
  const input = {
    revision: 0,
    providers: [provider],
    stages: { model: { providerId: 'team', model: 'glb-v1' } },
  };
  assert.equal((await f.api(input, { origin: 'https://other.example' })).status, 403);
  assert.equal((await f.api(input, { 'content-type': 'text/plain' })).status, 415);
  assert.equal(
    (await f.api({ ...input, providers: [{ ...provider, baseUrl: 'https://u:pass@team.example/v1' }] }))
      .status,
    400,
  );
  assert.equal(
    (await f.api({ ...input, providers: [{ ...provider, baseUrl: 'https://team.example/v1?token=foo' }] }))
      .status,
    400,
  );
  assert.equal((await f.api({ ...input, providers: [{ ...provider, concurrency: 17 }] })).status, 400);
  assert.equal(
    (await f.api({ ...input, stages: { concept: { providerId: 'missing', model: 'img' } } })).status,
    400,
  );
  const accepted = (await f.api(input)).data;
  const change = { ...accepted.providers[0], baseUrl: 'https://another.example' };
  const move = { ...accepted, providers: [change] };
  assert.match((await f.api(move)).data.error, /重新输入/);
  const p = f.app.harness.create({ title: '任务', brief: '一个盒子', mode: 'local' });
  f.app.repo.change(p.id, (state) =>
    state.tasks.push({
      op: 'model',
      status: 'waiting',
      requestKey: 'paid',
      mediaRoute: { providerId: 'team', baseUrl: change.baseUrl, model: 'glb-v1' },
    }),
  );
  assert.equal(
    (await f.api({ ...move, providers: [{ ...change, apiKey: 'fresh-secret' }] })).data.code,
    'MODEL_PROVIDER_BUSY',
  );
  assert.equal((await f.api({ ...accepted, providers: [], stages: {} })).status, 409);
  f.app.repo.change(p.id, (state) => {
    state.tasks[0].status = 'done';
  });
  assert.equal((await f.api({ ...accepted, providers: [], stages: {} })).status, 200);
  assert.equal(f.app.modelSettings.resolve('model').explicit, false);
});

test('copying a database to a new machine requires re-entering credentials while preserving model choices', async (t) => {
  const f = await fixture(t);
  const input = {
    revision: 0,
    providers: [provider],
    stages: { concept: { providerId: 'team', model: 'illustrator' } },
  };
  assert.equal((await f.api(input)).status, 200);
  f.env.STUDIO_MODEL_SETTINGS_KEY_FILE = join(f.directory, 'machine-b', 'key');
  await f.open();
  const migrated = (await f.api()).data;
  assert.equal(migrated.providers[0].hasKey, false);
  assert.equal(f.app.modelSettings.resolve('concept').configured, false);
  assert.equal(f.app.modelSettings.resolve('concept').model, 'illustrator');
  const repaired = await f.api({
    ...migrated,
    providers: [{ ...migrated.providers[0], apiKey: 'new-machine-secret' }],
  });
  assert.equal(repaired.data.providers[0].hasKey, true);
  assert.equal(f.app.modelSettings.resolve('concept').apiKey, 'new-machine-secret');
});
