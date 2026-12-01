import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applySpatialRules,
  checkScene,
  modelMount,
  placeObject,
  proposeSpatialRepair,
} from '../../capabilities/tools/scene/spatial.mjs';

const obj = (id, x, z, extra = {}) => ({
  id,
  assetKey: id,
  name: id,
  kind: 'prop',
  modelUrl: null,
  x,
  z,
  rotation: 0,
  anchors: [{ id: `${id}/front`, position: [0, 0, 0.55] }],
  ...extra,
});
const card = (dimensions, extra = {}) => ({
  obb: { center: [0, 0, 0], halfSize: dimensions.map((v) => v / 2), yaw: 0 },
  uniformScale: 1,
  front: [0, 0, 1],
  points: [],
  ...extra,
});
const floor = { id: 'hall', y: 0, bounds: [-5, -5, 5, 5] };
const spec = (rules = [], floors = [floor], phases = []) => ({ spatial: { rules, floors, phases } });
const codes = (report) => report.issues.map((i) => i.code);
const point = (v) => v.map((x) => Math.round(x * 1e6) / 1e6);

test('arbitrary model pivots are mounted by their OBB bottom; front drives yaw while slot scale stays unchanged', () => {
  const support = obj('counter', 0, 0, { assetCard: card([3, 1, 3]) }),
    target = obj('pickup', 3, 0);
  const machine = obj('machine', -4, 0, {
    assetCard: card([1, 1, 1], {
      obb: { center: [4, -2, 8], halfSize: [1, 1, 1], yaw: 20 },
      uniformScale: 0.5,
    }),
  });
  const params = spec([
    { type: 'on', objectId: 'machine', targetId: 'counter' },
    { type: 'facing', objectId: 'machine', targetId: 'pickup' },
  ]);
  assert.deepEqual(modelMount(machine.assetCard), { position: [-2, 1.5, -4], scale: [0.5, 0.5, 0.5] });
  const r = placeObject({ objects: [support, target, machine] }, { id: 'machine' }, params);
  assert.deepEqual(r.issues, []);
  assert.equal(r.object.engineTransform.y, 1);
  assert.deepEqual(r.object.engineTransform.scale, [1, 1, 1]);
  assert.equal(r.object.rotation, 90);
  assert.deepEqual(point([r.object.x, r.object.z]), [0, 0]);
  assert.equal(checkScene({ objects: [support, target, r.object] }, params).ok, true);
  const wide = { ...machine, assetCard: card([5, 1, 1]) };
  const no = placeObject(
    { objects: [support, target, wide] },
    { id: 'machine', supportId: 'counter', searchRadius: 0 },
    params,
  );
  assert.equal(no.ok, false);
  assert(codes(no).includes('SUPPORT_OVERHANG'));
});

test('unsupported surface, wrong rotations, floating and bounds produce actionable reports', () => {
  const s = {
    objects: [
      obj('oven', 6, 0, { engineTransform: { y: 0.6, euler: [0, 0, 0], scale: [1, 1, 1] } }),
      obj('wall', 1, 0),
    ],
  };
  const result = checkScene(s, spec([{ type: 'facing', objectId: 'oven', targetId: 'wall' }]));
  for (const name of ['OUT_OF_BOUNDS', 'FLOATING', 'WRONG_FACING']) assert(codes(result).includes(name));
  assert.equal(placeObject(s, { id: 'oven', supportId: 'unknown' }, spec()).ok, false);
  const unconfirmed = obj('unknown', 0, 0, { modelUrl: '/missing-card' });
  assert(
    checkScene({ objects: [unconfirmed] }, spec()).warnings.some((w) => w.code === 'GEOMETRY_UNAVAILABLE'),
  );
  assert(
    codes(
      placeObject({ objects: [unconfirmed, s.objects[1]] }, { id: 'unknown', faceTargetId: 'wall' }, spec()),
    ).includes('FRONT_UNVERIFIED'),
  );
});

test('rotated footprints distinguish near parallel shelves; approved contacts do not penetrate', () => {
  const a = obj('a', 0, 0, { rotation: 45, assetCard: card([3, 1, 0.1]) });
  const b = obj('b', 0.2, 0.2, { rotation: 45, assetCard: card([3, 1, 0.1]) });
  assert.equal(checkScene({ objects: [a, b] }, spec()).ok, true);
  assert(codes(checkScene({ objects: [a, { ...b, x: 0, z: 0 }] }, spec())).includes('COLLISION'));
  const thin = obj('plate', 0, 0, {
    assetCard: card([0.5, 0.05, 0.5]),
    placement: { supportId: 'a' },
    engineTransform: { y: 1, euler: [0, 0, 0], scale: [1, 1, 1] },
  });
  assert(codes(checkScene({ objects: [a, thin] }, spec())).includes('SUPPORT_OVERHANG'));
});

test('voxel review distinguishes empty gaps inside overlapping OBBs from intersecting sampled geometry', () => {
  const left = Array.from({ length: 64 }, (_, i) => [-0.4, (i % 8) / 10 - 0.4, Math.floor(i / 8) / 10 - 0.4]);
  const right = left.map(([, y, z]) => [0.4, y, z]);
  const a = obj('shelf', 0, 0, { assetCard: card([1, 1, 1], { points: left }) });
  const b = obj('cup', 0, 0, { assetCard: card([1, 1, 1], { points: right }) });
  assert.equal(checkScene({ objects: [a, b] }, spec()).ok, true);
  assert(codes(checkScene({ objects: [a, { ...b, assetCard: a.assetCard }] }, spec())).includes('COLLISION'));
});

test('a physically valid layout can have a blocked route only in one phase', () => {
  const layout = {
    objects: [
      obj('start', -2, 0, { kind: 'character' }),
      obj('end', 2, 0, { walkObstacle: false }),
      obj('wall', 0, 0, { assetCard: card([0.2, 1, 3.8]), activePhases: ['closed'] }),
    ],
  };
  const contract = spec(
    [{ type: 'route', fromId: 'start', toId: 'end', floorId: 'hall', radius: 0.25 }],
    [{ ...floor, bounds: [-3, -2, 3, 2] }],
    [{ id: 'closed' }, { id: 'open' }],
  );
  const report = checkScene(layout, contract);
  assert.deepEqual(codes(report), ['ROUTE_BLOCKED']);
  assert.equal(report.issues[0].phase, 'closed');
  assert(report.issues[0].objectIds.includes('wall'));
  assert.equal(
    checkScene(
      {
        ...layout,
        objects: [...layout.objects.slice(0, 2), { ...layout.objects[2], assetCard: card([0.2, 1, 1.5]) }],
      },
      contract,
    ).ok,
    true,
  );
  assert(
    codes(checkScene(layout, spec(contract.spatial.rules, [], contract.spatial.phases))).includes(
      'ROUTE_FLOOR_UNVERIFIED',
    ),
  );
});

test('graybox placement follows dependency order and phase rules; conflicting static relations are rejected', () => {
  const layout = { objects: [obj('lamp', 0, 0), obj('table', 2, 0), obj('riser', 3, 0)] };
  const params = spec(
    [
      { type: 'on', objectId: 'lamp', targetId: 'table' },
      { type: 'on', objectId: 'table', targetId: 'riser' },
      { type: 'visibility', objectId: 'lamp', phase: 'first', visible: false },
    ],
    [floor],
    [{ id: 'first' }, { id: 'last' }],
  );
  const result = applySpatialRules(layout, params);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.scene.objects[0].activePhases, ['last']);
  assert.equal(result.scene.objects[0].engineTransform.y, 2);
  assert.equal(result.scene.objects[1].engineTransform.y, 1);
  assert.equal(checkScene(result.scene, params).ok, true);
  assert.equal(placeObject(result.scene, { id: 'lamp', supportId: 'riser' }, params).ok, false);
  assert.equal(layout.objects[0].engineTransform, undefined);
});

test('repair returns an improved immutable candidate only for editable obstructions', () => {
  const layout = { objects: [obj('locked', 0, 0), obj('move', 0, 0)] };
  const params = spec();
  const report = checkScene(layout, params);
  const blocked = proposeSpatialRepair(layout, params, report.issues, { lockedIds: ['locked', 'move'] });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.scene, layout);
  const fixed = proposeSpatialRepair(layout, params, report.issues, { editableIds: ['move'] });
  assert.equal(fixed.ok, true);
  assert.deepEqual(fixed.changedIds, ['move']);
  assert.equal(layout.objects[1].x, 0);
  assert.equal(checkScene(fixed.scene, params).ok, true);
});

test('measured geometry and child mount compensate an artist-scaled slot without moving anchors', () => {
  const originalScale = [2, 4, 0.5],
    assetCard = card([2, 1, 2], {
      calibrationSlotScale: originalScale,
      uniformScale: 1.5,
      obb: { center: [2, 2, -1], halfSize: [1, 0.5, 1], yaw: 45 },
      front: [1, 0, 1],
    });
  const o = obj('appliance', 0, 0, {
    assetCard,
    engineTransform: { scale: originalScale, euler: [0, 0, 0], y: 0 },
  });
  const mount = modelMount(assetCard);
  assert.deepEqual(mount.scale, [0.75, 0.375, 3]);
  assert.deepEqual(mount.position, [-1.5, -0.5625, 3]);
  const scene = { objects: [o, obj('lamp', 0, 0)] };
  const r = placeObject(scene, { id: 'lamp', supportId: 'appliance', searchRadius: 0 }, spec());
  assert.equal(r.object.engineTransform.y, 1.5);
  const target = obj('pickup', 4, 4);
  const facing = placeObject({ objects: [o, target] }, { id: o.id, faceTargetId: target.id }, spec());
  assert.equal(facing.object.rotation, 0);
  assert.deepEqual(facing.object.anchors, o.anchors);
  assert.deepEqual(facing.object.engineTransform.scale, originalScale);
});

test('floor assignments bind the upper level and check actual slot elevation and phase state', () => {
  const params = spec(
    [{ type: 'visibility', objectId: 'table', phase: 'opening', visible: false }],
    [floor, { ...floor, id: 'upper', y: 3 }],
    [{ id: 'opening' }, { id: 'built' }],
  );
  params.spatial.floorByObjectId = { table: 'upper' };
  const scene = { objects: [obj('table', 0, 0), obj('chair', 0, 0)] },
    result = applySpatialRules(scene, params);
  assert.equal(result.ok, true);
  assert.equal(result.scene.initialPhase, 'opening');
  assert.deepEqual(result.scene.objects[0].activePhases, ['built']);
  assert.equal(result.scene.objects[0].initialVisible, false);
  assert.equal(result.scene.objects[0].engineTransform.y, 3);
  assert.equal(checkScene(result.scene, params).ok, true);
  assert(codes(checkScene(scene, params)).includes('FLOOR_MISMATCH'));
  const actual = {
    ...result.scene,
    objects: result.scene.objects.map((o) => (o.id === 'table' ? { ...o, initialVisible: true } : o)),
  };
  assert(codes(checkScene(actual, params)).includes('VISIBILITY_MISMATCH'));
  assert(
    codes(placeObject(result.scene, { id: 'table', floorId: 'hall' }, params)).includes('FLOOR_MISMATCH'),
  );
});

test('independent scene checks reject dirty support loops and conflicting active relation records', () => {
  const scene = { objects: [obj('a', 0, 0), obj('b', 2, 0), obj('c', 4, 0)] };
  const contract = spec([
    { type: 'on', objectId: 'a', targetId: 'b' },
    { type: 'on', objectId: 'b', targetId: 'a' },
    { type: 'facing', objectId: 'b', targetId: 'c' },
    { type: 'facing', objectId: 'b', targetId: 'a' },
  ]);
  const errors = codes(checkScene(scene, contract));
  assert(errors.includes('PLACEMENT_CYCLE'));
  assert(errors.includes('PLACEMENT_CONSTRAINT_CONFLICT'));
});
