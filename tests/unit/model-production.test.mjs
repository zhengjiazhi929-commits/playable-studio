import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeReference, makeConcept, makeModel, validateModel } from '../../capabilities/tools/model-production/tools.mjs';
import { createArtProvider, MediaGatewayError } from '../../capabilities/tools/model-production/provider.mjs';
import { modelReviewPreview } from '../../capabilities/tools/model-production/review-preview.mjs';

const oven = { id: 'oven', kind: 'oven', name: '烤箱', parts: ['body', 'door'] };
const glb = makeModel(oven);
const ref = makeReference();
const baseUrl = 'https://media.company.test/v1';
const jobId = 'job-oven-1';
const request = {
  stage: 'concept',
  asset: oven,
  inputs: [{ ...ref, role: 'reference' }],
  idempotencyKey: 'run1.oven.concept',
  instructions: '参考图仅为本地测试',
};
const jsonResponse = (data) => new Response(JSON.stringify(data), { status: 200 });

function modifyModel(edit) {
  const chunkLength = glb.readUInt32LE(12);
  const doc = JSON.parse(glb.subarray(20, 20 + chunkLength).toString('utf8'));
  const bin = Buffer.from(glb.subarray(20 + chunkLength));
  edit(doc, bin.subarray(8));
  const json = Buffer.from(JSON.stringify(doc));
  const padded = Buffer.alloc(Math.ceil(json.length / 4) * 4, 0x20);
  json.copy(padded);
  const head = Buffer.from(glb.subarray(0, 20));
  head.writeUInt32LE(head.length + padded.length + bin.length, 8);
  head.writeUInt32LE(padded.length, 12);
  return Buffer.concat([head, padded, bin]);
}

test('fixture pack produces identifiable images and renderable GLB with articulated named parts', () => {
  const concept = makeConcept(oven, ref);
  for (const image of [ref, concept]) {
    assert.equal(image.mime, 'image/png');
    assert.equal(image.mode, 'local-fixture');
    assert.equal(image.bytes.toString('ascii', 1, 4), 'PNG');
    assert.ok(image.bytes.length > 600);
  }
  assert.notDeepEqual(concept.bytes, ref.bytes);
  assert.throws(() => makeConcept(oven), /参考图/);
  assert.throws(() => makeModel({ parts: ['door', 'door'] }), /唯一/);
  const doc = JSON.parse(glb.subarray(20, 20 + glb.readUInt32LE(12)).toString('utf8'));
  assert.equal(doc.asset.extras.companyStyleApproved, false);
  assert.equal(doc.asset.extras.productionMode, 'local-fixture');
  assert.notDeepEqual(doc.nodes.find((n) => n.name === 'door').translation, [0, 0, 0]);
  const result = validateModel(glb, oven);
  assert.equal(result.ok, true, result.issues.join(' '));
  assert.ok(result.evidence.meshCount >= 2);
  assert.ok(result.evidence.materialCount >= 2);
  assert.deepEqual(
    result.evidence.parts.map((part) => part.required),
    ['body', 'door'],
  );
  for (const kind of ['apple', 'counter', 'coffee', 'plant', 'prop']) {
    const asset = { id: kind, kind, parts: ['主体'] };
    assert.equal(validateModel(makeModel(asset), asset).ok, true);
  }
});

test('review views show the actual model and reflect edits to a component transform', async () => {
  const movedDoor = modifyModel(doc => {
    doc.nodes.find(node => node.name === 'door').translation[0] += 1;
  });
  const before = await modelReviewPreview(glb);
  const after = await modelReviewPreview(movedDoor);
  assert.equal(before.bytes.readUInt32BE(16), 3 * before.bytes.readUInt32BE(20));
  assert.notDeepEqual(before.bytes, after.bytes);
  assert.equal(await modelReviewPreview(Buffer.from('invalid glb')), null);
});

test('a plain single model can use arbitrary node names; named movable components need their own geometry', () => {
  const unnamed = modifyModel((doc) => {
    for (const node of doc.nodes) delete node.name;
  });
  assert.equal(validateModel(unnamed, { parts: ['body'] }).ok, true);
  assert.equal(validateModel(unnamed, { parts: ['door'] }).ok, false);
  const overlapping = modifyModel((doc) => {
    doc.nodes[0].name = 'body';
    doc.nodes[0].children = [2];
  });
  assert.equal(validateModel(overlapping, oven).ok, false);
});

test('gate rejects corrupt GLBs, absent parts, material dependencies and malformed data', () => {
  const cases = [
    [glb.subarray(0, -4), 'invalid_glb', 'model'],
    [
      modifyModel((doc) => {
        doc.images = [{ bufferView: 0, mimeType: 'image/png' }];
      }),
      'invalid_image',
      'import',
    ],
    [
      modifyModel((doc, binary) => {
        const position = doc.meshes[0].primitives[0].attributes.POSITION;
        const view = doc.bufferViews[doc.accessors[position].bufferView];
        binary.writeFloatLE(NaN, view.byteOffset);
      }),
      'geometry',
      'model',
    ],
    [
      modifyModel((doc, binary) => {
        const index =
          doc.accessors.push({ bufferView: 0, componentType: 5125, count: 3, type: 'SCALAR' }) - 1;
        doc.meshes[0].primitives[0].indices = index;
        binary.writeUInt32LE(0xfffffffc, 0);
      }),
      'indices',
      'model',
    ],
    [
      modifyModel((doc) => {
        doc.images = [{ uri: 'textures/door.png' }];
      }),
      'external_image',
      'import',
    ],
    [
      modifyModel((doc) => {
        doc.buffers[0].uri = 'https://assets.test/mesh.bin';
      }),
      'external_buffer',
      'model',
    ],
    [
      modifyModel((doc) => {
        delete doc.meshes[0].primitives[0].material;
      }),
      'missing_material',
      'import',
    ],
    [
      modifyModel((doc) => {
        doc.nodes[2].name = 'knob';
      }),
      'missing_part',
      'model',
    ],
    [
      modifyModel((doc) => {
        doc.nodes[2].children = [0];
      }),
      'node_reference',
      'model',
    ],
    [
      modifyModel((doc) => {
        doc.bufferViews[0].byteLength = 3;
      }),
      'geometry',
      'model',
    ],
  ];
  for (const [buffer, code, stage] of cases) {
    const result = validateModel(buffer, oven);
    assert.equal(result.ok, false, code);
    assert.ok(
      result.problems.some((p) => p.code === code && p.stage === stage),
      JSON.stringify(result.problems),
    );
  }
});

test('gateway submits actual reference bytes and retries with the same idempotency key, resume only polls', async () => {
  const calls = [];
  const provider = createArtProvider({
    baseUrl,
    apiKey: 'test-secret',
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (options.method === 'POST') return jsonResponse({ id: jobId, status: 'waiting' });
      return jsonResponse({
        id: jobId,
        status: 'done',
        files: [{ mime: ref.mime, base64: ref.bytes.toString('base64') }],
      });
    },
  });
  for (let n = 0; n < 2; n++) assert.equal((await provider.submit(request)).status, 'waiting');
  const result = await provider.poll(jobId);
  assert.deepEqual(result.files[0].bytes, ref.bytes);
  for (const { url, options } of calls.slice(0, 2)) {
    assert.equal(url, baseUrl + '/jobs');
    assert.equal(options.headers.authorization, 'Bearer test-secret');
    assert.equal(options.headers['idempotency-key'], request.idempotencyKey);
    assert.equal(options.redirect, 'error');
    const body = JSON.parse(options.body);
    assert.equal(body.asset.id, oven.id);
    assert.deepEqual(body.inputs[0], {
      mime: ref.mime,
      role: 'reference',
      base64: ref.bytes.toString('base64'),
    });
    assert.equal(body.instructions, request.instructions);
  }
  assert.equal(calls[2].url, baseUrl + '/jobs/' + jobId);
  assert.equal(calls[2].options.body, undefined);
});

test('a multipart model uses one whole concept and downloads the model from the same gateway', async () => {
  const calls = [];
  const provider = createArtProvider({
    baseUrl,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith('/jobs'))
        return jsonResponse({
          id: jobId,
          status: 'done',
          files: [{ mime: 'model/gltf-binary', url: 'files/oven.glb' }],
        });
      return new Response(glb);
    },
  });
  const concept = makeConcept(oven, ref);
  const input = { ...concept, role: 'concept' };
  const result = await provider.submit({
    stage: 'model',
    asset: oven,
    inputs: [input],
    idempotencyKey: 'oven.model',
  });
  assert.deepEqual(result.files[0].bytes, glb);
  assert.equal(calls[1].url, baseUrl + '/files/oven.glb');
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body.inputs, [{ role: 'concept', mime: concept.mime, base64: concept.bytes.toString('base64') }]);
  assert.deepEqual(body.asset.parts, ['body', 'door']);
  for (const inputs of [[{ ...input, role: 'part', part: 'door' }], [input, input]]) {
    await assert.rejects(provider.submit({ stage: 'model', asset: oven, inputs, idempotencyKey: 'rejected' }), /一张资产概念图/);
  }
  await assert.rejects(provider.submit({
    stage: 'model', asset: oven, inputs: [{ ...input, part: 'door' }], idempotencyKey: 'part-not-allowed',
  }), /完整资产/);
  assert.equal(calls.length, 2);
});

test('model gateway sends whole views in order and rejects missing directions, duplicate angles, parts and excess images before dispatch', async () => {
  const received = [];
  const gateway = createArtProvider({ baseUrl, maxInputImages: 3, fetchImpl: async (_, opts) => {
    received.push(JSON.parse(opts.body));
    return jsonResponse({ id: jobId, status: 'waiting' });
  } });
  const primary = { ...makeConcept(oven, ref), role: 'concept', view: 'unknown' };
  const left = { ...ref, role: 'concept', view: 'left' };
  const model = inputs => gateway.submit({ stage: 'model', asset: oven, inputs, idempotencyKey: 'model-input-views' });
  await model([primary, left]);
  assert.deepEqual(received[0].inputs.map(f => [f.view, f.base64]), [
    ['unknown', primary.bytes.toString('base64')], ['left', left.bytes.toString('base64')],
  ]);
  for (const inputs of [
    [primary, { ...left, view: undefined }], [primary, left, left], [primary, { ...left, view: 'unknown' }],
    [primary, { ...left, view: '__proto__' }], [primary, { ...left, role: 'reference' }],
    [primary, { ...left, part: 'door' }], [primary, left, { ...left, view: 'back' }, { ...left, view: 'right' }],
  ]) await assert.rejects(model(inputs), MediaGatewayError);
  assert.equal(received.length, 1);
});

test('gateway prevents invalid input, unexpected media URLs, empty success and mismatched IDs', async () => {
  const shouldNotCall = createArtProvider({ baseUrl, fetchImpl: () => assert.fail('unexpected fetch') });
  await assert.rejects(shouldNotCall.submit({ ...request, inputs: [] }), /参考图/);
  await assert.rejects(shouldNotCall.submit({ ...request, inputs: [{ ...ref, role: 'part' }] }), /参考图/);
  await assert.rejects(
    shouldNotCall.submit({
      ...request,
      inputs: [{ bytes: Buffer.from('bad'), mime: 'image/png', role: 'reference' }],
    }),
    /签名/,
  );
  for (const response of [
    { id: 'another-id', status: 'waiting' },
    { id: jobId, status: 'done', files: [{ mime: 'model/gltf-binary', part: 'door', url: 'files/door.glb' }] },
    { id: jobId, status: 'done', files: [] },
    { id: jobId, status: 'done', files: [{ mime: 'image/png', url: 'https://outside.test/x' }] },
  ]) {
    let count = 0;
    const provider = createArtProvider({
      baseUrl,
      fetchImpl: async () => {
        count++;
        return jsonResponse(response);
      },
    });
    await assert.rejects(provider.poll(jobId), MediaGatewayError);
    assert.equal(count, 1);
  }
  const failing = createArtProvider({
    baseUrl,
    apiKey: 'VERY-SECRET',
    fetchImpl: async () =>
      jsonResponse({
        id: jobId,
        status: 'failed',
        error: 'bad VERY-SECRET via https://private.test?key=foo',
      }),
  });
  assert.doesNotMatch((await failing.poll(jobId)).error, /VERY-SECRET|private\.test/);
  const busy = createArtProvider({ baseUrl, fetchImpl: async () => new Response(null, { status: 429 }) });
  await assert.rejects(busy.poll(jobId), (error) => error.retryable && error.status === 429);
});
