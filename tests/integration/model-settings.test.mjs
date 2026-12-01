import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  };
}

const provider = {
  id: 'team',
  name: '团队网关',
  baseUrl: 'https://team.example/v1/',
  apiKey: 'only-on-this-machine',
  concurrency: 4,
};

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
