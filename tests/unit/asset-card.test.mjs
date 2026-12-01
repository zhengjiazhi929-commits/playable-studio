import test from 'node:test';
import assert from 'node:assert/strict';
import { Document, NodeIO } from '@gltf-transform/core';
import { BoxGeometry, Quaternion, Vector3 } from 'three';
import { measureModel } from '../../capabilities/tools/model-production/asset-card.mjs';

async function boxModel() {
  const doc = new Document(), buffer = doc.createBuffer(), geometry = new BoxGeometry(4, 2, 1);
  const accessor = (type, array) => doc.createAccessor().setType(type).setArray(array).setBuffer(buffer);
  const primitive = doc.createPrimitive().setAttribute('POSITION', accessor('VEC3', geometry.attributes.position.array))
    .setIndices(accessor('SCALAR', geometry.index.array));
  const parent = doc.createNode('parent').setTranslation([6, 7, 9])
    .setRotation(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 6).toArray());
  parent.addChild(doc.createNode('box').setMesh(doc.createMesh().addPrimitive(primitive)).setScale([0.5, 1, 1]));
  doc.getRoot().setDefaultScene(doc.createScene().addChild(parent));
  return new NodeIO().writeBinary(doc);
}

test('upright OBB measures the transformed rectangle rather than its world bounding box; area samples are on surfaces', async () => {
  const bytes = await boxModel(), count = 256, result = await measureModel(bytes, count);
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-5, a + ' vs ' + b);
  [6,7,9].forEach((n, i) => near(result.obb.center[i], n));
  [2,2,1].forEach((n, i) => near(result.dimensions[i], n));
  near(result.obb.yaw, 30);
  assert.deepEqual(result.points, (await measureModel(bytes, count)).points);
  for (const p of result.points) {
    const local = new Vector3(...p).sub(new Vector3(6,7,9))
      .applyAxisAngle(new Vector3(0,1,0), -Math.PI / 6);
    near(Math.max(Math.abs(local.x), Math.abs(local.y), Math.abs(local.z) * 2), 1);
  }
});
