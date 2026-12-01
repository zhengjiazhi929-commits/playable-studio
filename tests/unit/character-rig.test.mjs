import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Document, NodeIO } from '@gltf-transform/core';
import { inspectCharacterRig, verifyCharacterRigWithBlender } from '../../capabilities/tools/model-production/character-rig.mjs';

function rigDocument() {
  const doc = new Document(), buffer = doc.createBuffer();
  const scene = doc.createScene('Scene');
  const hip = doc.createNode('骨盆'), arm = doc.createNode('肘关节').setTranslation([0, 1, 0]);
  hip.addChild(arm);
  const accessor = (type, array) => doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const position = accessor('VEC3', new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const indices = accessor('VEC4', new Uint8Array([0,0,0,0, 1,0,0,0, 1,0,0,0]));
  const weights = accessor('VEC4', new Uint8Array([255,0,0,0, 255,0,0,0, 255,0,0,0])).setNormalized(true);
  const primitive = doc.createPrimitive().setAttribute('POSITION', position).setAttribute('JOINTS_0', indices).setAttribute('WEIGHTS_0', weights);
  const mesh = doc.createMesh('身体').addPrimitive(primitive);
  const node = doc.createNode('职员').setMesh(mesh);
  const skin = doc.createSkin().addJoint(hip).addJoint(arm);
  node.setSkin(skin);
  scene.addChild(node).addChild(hip);
  const clip = (name, target) => {
    const input = accessor('SCALAR', new Float32Array([0, 0.7]));
    const output = accessor('VEC3', new Float32Array([0, 1, 0, 0.3, 1, 0]));
    const sampler = doc.createAnimationSampler().setInput(input).setOutput(output);
    const channel = doc.createAnimationChannel().setSampler(sampler).setTargetNode(target).setTargetPath('translation');
    doc.createAnimation(name).addSampler(sampler).addChannel(channel);
  };
  clip('移动整件模型', node);
  clip('递餐', arm);
  return { doc, weights, indices, skin, node, scene, primitive, arm, hip, accessor };
}
async function fixture(modify) {
  const scene = rigDocument();
  modify?.(scene);
  return Buffer.from(await new NodeIO().writeBinary(scene.doc));
}

test('inspect rig accepts normalized integer weights and localized bone names, keeping original skeletal clip index', async () => {
  const result = await inspectCharacterRig(await fixture());
  assert.equal(result.status, 'bound');
  assert.equal(result.joints, 2);
  assert.equal(result.usedJoints, 2);
  assert.equal(result.weightedVertices, 3);
  assert.equal(result.clips.length, 1);
  assert.equal(result.clips[0].name, '递餐');
  assert.equal(result.clips[0].index, 1);
  assert.ok(Math.abs(result.clips[0].duration - 0.7) < 0.00001);
});

test('a detached skeleton never passes as bound geometry', async () => {
  const result = await inspectCharacterRig(await fixture(({ node }) => node.setSkin(null)));
  assert.equal(result.status, 'unbound');
  assert.equal(result.weightedVertices, 0);
});

test('zero weights, non-normalized totals, bad joint indices, incomplete channels and singular bind matrices fail', async () => {
  const invalid = [
    ({ weights }) => weights.getArray()[0] = 0,
    ({ weights }) => weights.getArray()[0] = 100,
    ({ indices }) => indices.getArray()[0] = 3,
    ({ primitive }) => primitive.setAttribute('WEIGHTS_0', null),
    ({ primitive, accessor }) => primitive.setIndices(accessor('SCALAR', new Uint16Array([0,0,0]))),
    ({ primitive, accessor }) => primitive.setIndices(accessor('SCALAR', new Uint16Array([0,1,45]))),
    ({ skin, accessor }) => skin.setInverseBindMatrices(accessor('MAT4', new Float32Array(32))),
  ];
  for (const modify of invalid) {
    const result = await inspectCharacterRig(await fixture(modify));
    assert.equal(result.status, 'invalid', result.reason);
  }
});
test('missing Blender returns unavailable without changing the structural report', async () => {
  const bytes = await fixture();
  const probe = await verifyCharacterRigWithBlender(bytes, { executable: '/does/not/exist/studio-blender' });
  assert.equal(probe.status, 'unavailable');
  assert.equal((await inspectCharacterRig(bytes)).status, 'bound');
});
test('invalid GLBs are rejected before Blender can run', async () => {
  assert.equal((await inspectCharacterRig(Buffer.alloc(0))).status, 'invalid');
  assert.equal((await verifyCharacterRigWithBlender(Buffer.alloc(0))).status, 'inconclusive');
});

function editSource(bytes, edit) {
  const end = 20 + bytes.readUInt32LE(12);
  const json = JSON.parse(bytes.toString('utf8', 20, end));
  edit(json);
  const encoded = Buffer.from(JSON.stringify(json));
  const padded = Buffer.alloc(Math.ceil(encoded.length / 4) * 4, 32);
  encoded.copy(padded);
  const header = Buffer.from(bytes.subarray(0, 20));
  const payload = bytes.subarray(end);
  header.writeUInt32LE(header.length + padded.length + payload.length, 8);
  header.writeUInt32LE(padded.length, 12);
  return Buffer.concat([header, padded, payload]);
}
test('broken skin references and duplicated joints do not silently become valid models', async () => {
  const bytes = await fixture();
  for (const edit of [
    json => { json.nodes.find(node => node.skin !== undefined).skin = 91; },
    json => json.skins[0].joints.push(json.skins[0].joints[0]),
    json => { json.skins[0].inverseBindMatrices = 313; },
  ]) assert.equal((await inspectCharacterRig(editSource(bytes, edit))).status, 'invalid');
  const unsupported = editSource(bytes, json => { json.extensionsRequired = ['EXT_unrecognized_deformer']; });
  assert.equal((await inspectCharacterRig(unsupported)).status, 'unsupported');
});
