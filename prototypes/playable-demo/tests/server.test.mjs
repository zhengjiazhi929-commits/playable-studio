import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHandler } from '../server/index.mjs'

const modelSpec = {
  title: '仓库供货', summary: '将货物从储物区运送至交付点。',
  rules: [{ name: '取货', trigger: '靠近货架', result: '获得货物。' }],
  assets: [
    { id: 'runner', name: '搬运员', role: 'player', color: '#d89e55', x: 0, z: 0 },
    { id: 'shelf', name: '货架', role: 'source', color: '#55b8d9', x: -3, z: -2 },
    { id: 'counter', name: '柜台', role: 'delivery', color: '#78a979', x: 3, z: -2 },
  ],
  runtime: { goal: 4, capacity: 2, reward: 1, interaction: 'auto' },
}
const modelEnv = { MODEL_BASE_URL: 'https://gateway.example/v1', MODEL_NAME: 'fixture', MODEL_API_KEY: 'mock-credential' }
const meshEnv = { MESHY_API_KEY: 'mock-meshy-credential' }
// Synthetic 32×32 PNG; the fake provider never stores it.
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAGUlEQVR4nO3BMQEAAADCoPVP7WENoAAAAG4MIAABt9NlCQAAAABJRU5ErkJggg=='
const reply = (value, status = 200) => new Response(JSON.stringify(value), { status })
const json = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })

async function fixture(t, env = {}, fetcher = () => assert.fail('unexpected upstream call')) {
  const server = createServer(createHandler({ env, fetcher }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port
  return (path, options) => fetch(base + path, options)
}

test('unconfigured capabilities contain only flags; missing adapters return actionable errors', async t => {
  const call = await fixture(t)
  assert.deepEqual(await (await call('/api/capabilities')).json(), { model: false, image3d: false })
  for (const path of ['/api/parse', '/api/models']) assert.equal((await call(path, json({}))).status, 503)
})

test('only local same-origin JSON requests can submit data to a provider', async t => {
  const call = await fixture(t, modelEnv)
  assert.equal((await call('/api/parse', json({ text: '仓库' }, { Origin: 'https://example.org' }))).status, 403)
  assert.equal((await call('/api/parse', json({ text: '仓库' }, { Origin: 'null' }))).status, 403)
  assert.equal((await call('/api/parse', { method: 'POST', body: 'text' })).status, 415)
  assert.equal((await call('/api/parse', json({ text: 'a'.repeat(60_001) }))).status, 400)
})

test('mock model gateway returns a validated spec and drops extra fields', async t => {
  const call = await fixture(t, modelEnv, async (url, options) => {
    assert.equal(url, 'https://gateway.example/v1/chat/completions')
    assert.equal(options.headers.Authorization, 'Bearer mock-credential')
    const request = JSON.parse(options.body)
    assert.equal(request.model, 'fixture')
    assert.deepEqual(JSON.parse(request.messages[1].content), { title: '搬运', text: '在仓库取货，送至柜台。' })
    return reply({ choices: [{ message: { content: JSON.stringify({ ...modelSpec, externalUrl: 'ignored' }) } }] })
  })
  const result = await call('/api/parse', json({ title: '搬运', text: '在仓库取货，送至柜台。' }))
  assert.equal(result.status, 200)
  assert.deepEqual(await result.json(), { spec: modelSpec })
})

test('invalid mock gateway output and upstream errors never become successful specs', async t => {
  let attempts = 0
  const call = await fixture(t, modelEnv, async () => {
    attempts++
    return attempts === 1 ? reply({ choices: [{ message: { content: JSON.stringify({ ...modelSpec, assets: [] }) } }] })
      : reply({ error: 'mock-credential' }, 401)
  })
  for (let i = 0; i < 2; i++) {
    const result = await call('/api/parse', json({ text: '搬运' }))
    assert.equal(result.status, 502)
    assert.doesNotMatch(await result.text(), /mock-credential/)
  }
})

test('mock Meshy create and progress match the documented asynchronous API', async t => {
  const statuses = ['PENDING', 'IN_PROGRESS', 'SUCCEEDED', 'CANCELED', 'FAILED']
  const signedUrl = 'https://assets.meshy.ai/example/output/model.glb?Expires=123'
  const call = await fixture(t, meshEnv, async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer mock-meshy-credential')
    if (options.method === 'POST') {
      assert.equal(url, 'https://api.meshy.ai/openapi/v1/image-to-3d')
      assert.deepEqual(JSON.parse(options.body), { image_url: image, target_formats: ['glb'] })
      return reply({ result: 'mock-task' })
    }
    assert.equal(url, 'https://api.meshy.ai/openapi/v1/image-to-3d/mock-task')
    const status = statuses.shift()
    return reply({ id: 'mock-task', status, progress: status === 'SUCCEEDED' ? 100 : 20, model_urls: { glb: signedUrl } })
  })
  const result = await call('/api/models', json({ image }))
  assert.equal(result.status, 202)
  assert.deepEqual(await result.json(), { id: 'mock-task' })
  for (const status of ['pending', 'running', 'succeeded', 'failed', 'failed']) {
    const data = await (await call('/api/models/mock-task')).json()
    assert.equal(data.status, status)
    if (status === 'succeeded') assert.equal(data.modelUrl, signedUrl)
    if (status === 'failed') assert.equal(typeof data.error, 'string')
  }
})

test('invalid images and non-Meshy result links are rejected', async t => {
  const call = await fixture(t, meshEnv, async () => reply({
    id: 'mock-task', status: 'SUCCEEDED', progress: 100, model_urls: { glb: 'https://example.org/different' },
  }))
  for (const image of ['https://example.org/image.png', 'data:image/png;base64,aW52YWxpZA==']) {
    assert.equal((await call('/api/models', json({ image }))).status, 400)
  }
  assert.equal((await call('/api/models/mock-task')).status, 502)
})
