import { isSceneAsset } from '../../../shared/scene-kind.js';
import {
  CONTACT,
  active,
  collision,
  floorId,
  inBounds,
  inside,
  issue,
  modelMount,
  point2,
  rectangularBounds,
  resolveObject,
  shape,
  vertex,
  worldFront,
  worldPoints,
} from './spatial-geometry.mjs';
import { routeIssue } from './spatial-routes.mjs';

export { modelMount };
export function placeholderDimensions(o) {
  const s = o?.engineTransform?.scale ?? [1, 1, 1];
  return vertex(s) && s.every((v) => v > 0) ? [...s] : null;
}
const asSpatial = (spec) => spec?.spatial ?? {};
const phases = (s) => (s.phases?.length ? s.phases.map((p) => p.id) : [undefined]);
const isFloorObject = (o) => o.surfaceRole === 'floor';
const relation = (obj, rules, type, scene, p) => {
  const matched = rules.find(
    (r) => r.type === type && (!r.phase || r.phase === p) && resolveObject(scene, r.objectId)?.id === obj.id,
  );
  return matched?.targetId ?? (type === 'on' ? obj.placement?.supportId : obj.placement?.faceTargetId);
};
function sameFloor(a, b) {
  return !floorId(a) || !floorId(b) || floorId(a) === floorId(b);
}
function selectFloor(o, spec) {
  return (
    spec.floors?.find((f) => f.id === floorId(o)) ??
    (!floorId(o) && spec.floors?.length === 1 ? spec.floors[0] : undefined)
  );
}
function supportHeight(support, footprint) {
  // For a measured, non-box mesh, a larger OBB alone does not guarantee that
  // a surface exists at the contact position (e.g. an empty frame or arch).
  if (!support.samples?.length) return true;
  const upper = (support.topSamples ??= worldPoints(support).filter(
    (p) => Math.abs(support.top - p[1]) <= CONTACT * 2,
  ));
  return upper.some((p) => inside([p[0], p[2]], footprint, CONTACT));
}
function physicalFor(scene, o, sh, shapes, spatial, phase) {
  const issues = [],
    rules = spatial.rules ?? [];
  const report = (c, m, other) => issues.push(issue(c, m, other ? [o.id, other] : [o.id], 'physical', phase));
  const floor = selectFloor(o, spatial);
  if (floorId(o) && !floor) report('FLOOR_UNKNOWN', '物体引用的楼层不存在。');
  if (floor && (!rectangularBounds(floor.bounds) || !Number.isFinite(floor.y)))
    report('FLOOR_INVALID', '楼层的有效边界或高度缺失。');
  else if (floor && !isSceneAsset(o) && !sh.polygon.every((p) => inBounds(p, floor.bounds, -CONTACT)))
    report('OUT_OF_BOUNDS', '物体部分超出当前楼层的可用边界。');
  const supportId = relation(o, rules, 'on', scene, phase),
    faceId = relation(o, rules, 'facing', scene, phase);
  const support = supportId ? resolveObject(scene, supportId) : null,
    surface = support ? shapes.get(support.id) : null;
  if (supportId && (!surface || !active(support, phase) || support.id === o.id || !sameFloor(o, support)))
    report('SUPPORT_UNAVAILABLE', '当前阶段无法使用指定的支撑面。', support?.id ?? supportId);
  else if ((!isSceneAsset(o) && !isFloorObject(o)) || surface) {
    const y = surface?.top ?? floor?.y ?? 0;
    if (sh.bottom > y + CONTACT) report('FLOATING', '物体底面高于支撑面。', support?.id);
    if (sh.bottom < y - CONTACT) report('PENETRATION', '物体底面穿入支撑面。', support?.id);
    if (surface && !sh.polygon.every((p) => inside(p, surface.polygon, CONTACT)))
      report('SUPPORT_OVERHANG', '物体底部放不进指定支撑面。', support.id);
    else if (surface && !supportHeight(surface, sh.polygon))
      report('SUPPORT_UNVERIFIED', '目标接触区域缺少可核实的台面，请确认台面或换一个摆放点。', support.id);
  }
  if (faceId) {
    const target = resolveObject(scene, faceId),
      front = worldFront(o);
    if (!target || !active(target, phase) || !front)
      report('FRONT_UNVERIFIED', '缺少可核对的功能正面或朝向目标。', target?.id ?? faceId);
    else {
      const dx = target.x - o.x,
        dz = target.z - o.z,
        len = Math.hypot(dx, dz) * Math.hypot(...front);
      if (len < 0.00001 || (dx * front[0] + dz * front[1]) / len < Math.cos((5 * Math.PI) / 180))
        report('WRONG_FACING', '物体的功能正面没有朝向指定目标。', target.id);
    }
  }
  return issues;
}
function collidePair(a, b) {
  return (
    !isSceneAsset(a.o) && !isSceneAsset(b.o) && !isFloorObject(a.o) && !isFloorObject(b.o) && collision(a, b)
  );
}
function collisionIssue(a, b, p) {
  return issue(
    'COLLISION',
    `${a.o.name ?? a.o.id} 与 ${b.o.name ?? b.o.id} 的几何发生重叠。`,
    [a.o.id, b.o.id],
    'physical',
    p,
  );
}
function relationIssues(scene, objects, rules, phase) {
  const issues = [],
    parents = new Map();
  for (const { o } of objects) {
    for (const kind of ['on', 'facing']) {
      const relevant = rules.filter(
        (r) =>
          r.type === kind && (!r.phase || r.phase === phase) && resolveObject(scene, r.objectId)?.id === o.id,
      );
      const values = new Set(relevant.map((r) => resolveObject(scene, r.targetId)?.id ?? r.targetId));
      if (values.size > 1)
        issues.push(
          issue(
            'PLACEMENT_CONSTRAINT_CONFLICT',
            '同一阶段对同一物体规定了多个互不相容的支撑或朝向。',
            [o.id, ...values],
            'logic',
            phase,
          ),
        );
    }
    const supportId = relation(o, rules, 'on', scene, phase);
    if (supportId) parents.set(o.id, resolveObject(scene, supportId)?.id ?? supportId);
  }
  const resolved = new Set();
  for (const first of parents.keys()) {
    const chain = new Set();
    let key = first;
    while (parents.has(key) && !resolved.has(key)) {
      if (chain.has(key)) {
        const ids = [...chain];
        issues.push(
          issue(
            'PLACEMENT_CYCLE',
            '同一阶段内的支撑关系形成了循环。',
            ids.slice(ids.indexOf(key)),
            'logic',
            phase,
          ),
        );
        break;
      }
      chain.add(key);
      key = parents.get(key);
    }
    for (const id of chain) resolved.add(id);
  }
  return issues;
}
export function checkScene(scene, spec = {}) {
  const spatial = asSpatial(spec),
    shapeMap = new Map(),
    issues = [],
    warnings = [];
  if (!Array.isArray(scene?.objects))
    return {
      ok: false,
      verified: false,
      issues: [issue('SCENE_MISSING', '缺少可检查的场景实例。')],
      warnings,
    };
  for (const o of scene.objects) {
    const sh = shape(o);
    if (!sh) {
      issues.push(issue('TRANSFORM_UNSUPPORTED', '需要可核对的直立姿态和正数缩放。', [o.id]));
      continue;
    }
    shapeMap.set(o.id, sh);
    if (o.modelUrl && o.assetCard?.sizeSource === 'model')
      warnings.push(
        issue('SIZE_REFERENCE_UNCONFIRMED', '沿用 GLB 文件的尺寸，尚未确认实际大小。请核对模型说明卡。', [
          o.id,
        ]),
      );
    if (!sh.measured)
      warnings.push(
        issue('GEOMETRY_UNAVAILABLE', '此旧版模型缺少几何说明卡，暂时只能按占位盒检查。', [o.id]),
      );
    if (isSceneAsset(o))
      warnings.push(
        issue(
          'ENVIRONMENT_INTERIOR_UNVERIFIED',
          '整体场景模型的内部墙面和楼板需用独立障碍物与楼层边界标记。',
          [o.id],
        ),
      );
  }
  for (const [id, expectedFloor] of Object.entries(spatial.floorByObjectId ?? {})) {
    const o = resolveObject(scene, id);
    if (!o || floorId(o) !== expectedFloor)
      issues.push(issue('FLOOR_MISMATCH', '实例所在楼层与已确认的规格不符。', [o?.id ?? id]));
  }
  const rules = spatial.rules ?? [];
  for (const r of rules) {
    if (r.phase && !phases(spatial).includes(r.phase))
      issues.push(issue('PHASE_UNKNOWN', '约束引用的阶段不存在。', [], 'logic', r.phase));
    if (r.type !== 'route' && !resolveObject(scene, r.objectId))
      issues.push(
        issue(
          'RULE_TARGET_UNKNOWN',
          '约束中指定的实例不存在或名称对应多个实例。',
          [r.objectId],
          'logic',
          r.phase,
        ),
      );
  }
  if (!spatial.floors?.length)
    warnings.push(issue('BOUNDS_UNSPECIFIED', '未提供楼层边界，无法核对场景是否出界。'));
  if (!rules.some((r) => r.type === 'route'))
    warnings.push(issue('ROUTES_UNSPECIFIED', '没有指定必须验收的行走路线。', [], 'logic'));
  for (const phase of phases(spatial)) {
    const present = [...shapeMap.values()].filter((s) => active(s.o, phase));
    issues.push(...relationIssues(scene, present, rules, phase));
    for (let i = 0; i < present.length; i++) {
      const a = present[i];
      issues.push(...physicalFor(scene, a.o, a, shapeMap, spatial, phase));
      for (let j = i + 1; j < present.length; j++)
        if (collidePair(a, present[j])) issues.push(collisionIssue(a, present[j], phase));
    }
    for (const r of rules) {
      if (r.phase && r.phase !== phase) continue;
      if (r.type === 'route') {
        const failure = routeIssue(scene, spatial, r, phase, shapeMap);
        if (failure) issues.push(failure);
      } else if (r.type === 'visibility') {
        const o = resolveObject(scene, r.objectId);
        const initial = scene.initialPhase ?? phases(spatial)[0];
        const observed =
          phase === initial && typeof o?.initialVisible === 'boolean' ? o.initialVisible : undefined;
        if (o && (active(o, phase) !== r.visible || (observed !== undefined && observed !== r.visible)))
          issues.push(
            issue('VISIBILITY_MISMATCH', '本阶段物体的启用状态与策划要求不符。', [o.id], 'logic', phase),
          );
      }
    }
  }
  return { ok: !issues.length, verified: !issues.length && !warnings.length, issues, warnings };
}
const directions = { left: [-1, 0], right: [1, 0], forward: [0, 1], back: [0, -1] };
function fail(code, message, ids = []) {
  return { ok: false, object: null, issues: [issue(code, message, ids)] };
}
function refer(scene, object) {
  return { ...scene, objects: scene.objects.map((o) => (o.id === object.id ? object : o)) };
}
function angle(v) {
  return ((v % 360) + 360) % 360;
}
export function placeObject(scene, intent, spec = {}) {
  const o = scene?.objects?.find((obj) => obj.id === intent?.id);
  if (!o) return fail('INSTANCE_UNKNOWN', '找不到要摆放的场景实例。', [intent?.id]);
  const spatial = asSpatial(spec),
    rules = spatial.rules ?? [],
    phaseList = phases(spatial).filter((p) => active(o, p));
  const relationFor = (type, key) => {
    const hard = rules
      .filter(
        (r) =>
          r.type === type &&
          (!r.phase || phaseList.includes(r.phase)) &&
          resolveObject(scene, r.objectId)?.id === o.id,
      )
      .map((r) => r.targetId);
    const ids = new Set(hard.map((id) => resolveObject(scene, id)?.id ?? id));
    const requested = resolveObject(scene, intent[key])?.id ?? intent[key];
    if (ids.size > 1 || (requested && ids.size && !ids.has(requested))) return { conflict: true };
    return { value: requested ?? [...ids][0] ?? o.placement?.[key] };
  };
  const on = relationFor('on', 'supportId'),
    face = relationFor('facing', 'faceTargetId');
  if (on.conflict || face.conflict)
    return fail('PLACEMENT_CONSTRAINT_CONFLICT', '摆放请求和已确认的场景关系冲突。', [o.id]);
  const subject = shape(o),
    support = on.value ? resolveObject(scene, on.value) : null,
    target = face.value ? resolveObject(scene, face.value) : null;
  if (!subject) return fail('TRANSFORM_UNSUPPORTED', '当前物体不是可自动摆放的直立姿态。', [o.id]);
  if (on.value && (!support || support.id === o.id))
    return fail('SUPPORT_UNAVAILABLE', '找不到可使用的支撑物。', [o.id, on.value]);
  if (face.value && (!target || target.id === o.id))
    return fail('FACING_TARGET_UNKNOWN', '找不到可使用的朝向目标。', [o.id, face.value]);
  if (target && !worldFront(o)) return fail('FRONT_UNVERIFIED', '正式资产的功能正面尚未标定。', [o.id]);
  const binding = { ...o.placement };
  const expectedFloor = spatial.floorByObjectId?.[o.id] ?? spatial.floorByObjectId?.[o.assetKey];
  if (intent.floorId && expectedFloor && intent.floorId !== expectedFloor)
    return fail('FLOOR_MISMATCH', '指定楼层与已确认的规格不符。', [o.id]);
  if (expectedFloor) binding.floorId = expectedFloor;
  if (on.value) binding.supportId = support.id;
  if (face.value) binding.faceTargetId = target.id;
  if (intent.floorId ?? floorId(o) ?? (support && floorId(support)))
    binding.floorId = intent.floorId ?? expectedFloor ?? floorId(o) ?? floorId(support);
  const floor = selectFloor({ ...o, placement: binding }, spatial),
    surface = support ? shape(support) : null;
  if (support && !surface) return fail('SUPPORT_UNAVAILABLE', '支撑物没有可读取的几何。', [o.id, support.id]);
  if (binding.floorId && !floor) return fail('FLOOR_UNKNOWN', '引用的目标楼层不存在。', [o.id]);
  const y = surface?.top ?? floor?.y ?? 0,
    expectedY = intent.y;
  if (expectedY != null && (!Number.isFinite(expectedY) || Math.abs(expectedY - y) > CONTACT))
    return fail('SUPPORT_MISMATCH', '请求高度与所选支撑面的高度不符。', [o.id]);
  const preferred = intent.preferred ?? [o.x, o.z];
  if (
    !point2(preferred) ||
    !Number.isFinite(y) ||
    (intent.rotation != null && !Number.isFinite(intent.rotation))
  )
    return fail('PLACEMENT_INVALID', '摆放参数中有无效数值。', [o.id]);
  let [x, z] = preferred;
  if (intent.region) {
    if (!['left', 'right', 'front', 'back', 'center'].includes(intent.region))
      return fail('REGION_UNKNOWN', '未知的摆放区域。', [o.id]);
    const b = surface
      ? [
          Math.min(...surface.polygon.map((p) => p[0])),
          Math.min(...surface.polygon.map((p) => p[1])),
          Math.max(...surface.polygon.map((p) => p[0])),
          Math.max(...surface.polygon.map((p) => p[1])),
        ]
      : floor?.bounds;
    if (!rectangularBounds(b))
      return fail('REGION_UNVERIFIED', '指定中心或边侧区域前，请先给出支撑面或楼层边界。', [o.id]);
    const u = intent.region === 'left' ? 0.25 : intent.region === 'right' ? 0.75 : 0.5,
      v = intent.region === 'back' ? 0.25 : intent.region === 'front' ? 0.75 : 0.5;
    x = b[0] + (b[2] - b[0]) * u;
    z = b[1] + (b[3] - b[1]) * v;
  } else if (surface && !intent.preferred && !inside([x, z], surface.polygon)) {
    x = support.x;
    z = support.z;
  }
  if (intent.direction) {
    const d = directions[intent.direction],
      dist = intent.distance ?? 0.5;
    if (!d || !(Number.isFinite(dist) && dist > 0 && dist <= 100))
      return fail('DIRECTION_INVALID', '移动方向或距离无效。', [o.id]);
    x += d[0] * dist;
    z += d[1] * dist;
  }
  const radius =
    intent.searchRadius ??
    (intent.direction
      ? 0
      : surface
        ? Math.min(10, Math.hypot(...surface.polygon[0].map((v, i) => v - surface.polygon[2][i])))
        : 1.5);
  if (!Number.isFinite(radius) || radius < 0 || radius > 30)
    return fail('SEARCH_RADIUS_INVALID', '摆放查找范围无效。', [o.id]);
  // A fixed radial sampling budget keeps one tool call bounded. Always test the
  // requested/authored position first, retaining hand-placed slots when valid.
  const step = Math.max(0.1, radius / 8),
    positions = [[x, z]];
  for (let ring = 1; ring * step <= radius + 1e-6; ring++) {
    const count = 8 * ring;
    for (let j = 0; j < count; j++) {
      const a = (j * Math.PI * 2) / count;
      positions.push([x + Math.cos(a) * ring * step, z + Math.sin(a) * ring * step]);
    }
  }
  const others = new Map(
    scene.objects
      .filter((p) => p.id !== o.id)
      .map((p) => [p.id, shape(p)])
      .filter(([, s]) => s),
  );
  let firstIssues;
  for (const [px, pz] of positions) {
    const dir = worldFront({ ...o, rotation: 0 });
    const rotation = target
      ? angle(((Math.atan2(target.x - px, target.z - pz) - Math.atan2(dir[0], dir[1])) * 180) / Math.PI)
      : angle(intent.rotation ?? o.rotation ?? 0);
    const object = {
      ...o,
      x: px,
      z: pz,
      rotation,
      placement: binding,
      engineTransform: {
        ...o.engineTransform,
        y,
        euler: [0, rotation, 0],
        scale: o.engineTransform?.scale ?? [1, 1, 1],
      },
    };
    const sh = shape(object),
      candidateScene = refer(scene, object),
      issues = [];
    for (const phase of phaseList) {
      issues.push(...physicalFor(candidateScene, object, sh, others, spatial, phase));
      if (issues.length) break;
      for (const b of others.values())
        if (active(b.o, phase) && collidePair(sh, b)) issues.push(collisionIssue(sh, b, phase));
      if (issues.length) break;
    }
    if (!issues.length) return { ok: true, object, issues: [] };
    firstIssues ??= issues;
  }
  return {
    ok: false,
    object: null,
    issues: firstIssues ?? [issue('PLACEMENT_FAILED', '指定区域没有可用位置。', [o.id])],
  };
}

// Graybox nodes are independently provisioned upstream. Apply dependency rules
// to the existing slots after they have all been allocated, placing supports first.
export function applySpatialRules(scene, spec = {}) {
  const spatial = asSpatial(spec),
    rules = spatial.rules ?? [];
  const floorsById = Object.entries(spatial.floorByObjectId ?? {});
  if (!rules.length && !floorsById.length) return { ok: true, scene, issues: [], changedIds: [] };
  const errors = [],
    changed = new Set(),
    intents = new Map(),
    states = new Map();
  let current = scene;
  for (const [id, target] of floorsById) {
    const o = resolveObject(current, id),
      floor = spatial.floors?.find((f) => f.id === target);
    if (!o || !floor) {
      errors.push(issue('FLOOR_UNKNOWN', '缺少楼层绑定中指定的实例或楼层。', [o?.id ?? id]));
      continue;
    }
    const next = {
      ...o,
      placement: { ...o.placement, floorId: target },
      engineTransform: {
        ...o.engineTransform,
        y: floor.y,
        euler: o.engineTransform?.euler ?? [0, o.rotation ?? 0, 0],
        scale: o.engineTransform?.scale ?? [1, 1, 1],
      },
    };
    if (JSON.stringify(next) !== JSON.stringify(o)) {
      current = refer(current, next);
      changed.add(o.id);
    }
  }
  if (phases(spatial)[0]) current = { ...current, initialPhase: phases(spatial)[0] };
  for (const r of rules) {
    if (r.type === 'route') continue;
    const object = resolveObject(scene, r.objectId);
    if (!object) {
      errors.push(
        issue('RULE_TARGET_UNKNOWN', '规格规则的目标实例缺失或不唯一。', [r.objectId], 'logic', r.phase),
      );
      continue;
    }
    if (r.type === 'visibility') {
      if (!r.phase || !phases(spatial).includes(r.phase) || typeof r.visible !== 'boolean') {
        errors.push(
          issue(
            'PHASE_UNKNOWN',
            '分阶段显示规则必须引用一个明确的阶段与状态。',
            [object.id],
            'logic',
            r.phase,
          ),
        );
        continue;
      }
      const list = states.get(object.id) ?? new Map();
      if (list.has(r.phase) && list.get(r.phase) !== r.visible)
        errors.push(
          issue(
            'VISIBILITY_CONFLICT',
            '同一资产在同一阶段有相互冲突的启用要求。',
            [object.id],
            'logic',
            r.phase,
          ),
        );
      list.set(r.phase, r.visible);
      states.set(object.id, list);
    } else if (r.type === 'on' || r.type === 'facing') {
      intents.set(object.id, { id: object.id });
    }
  }
  if (errors.length) return { ok: false, scene, issues: errors, changedIds: [] };
  for (const [id, list] of states) {
    const o = resolveObject(current, id),
      all = phases(spatial),
      initial = new Set(o.activePhases ?? all);
    for (const [p, shown] of list) {
      if (shown) initial.add(p);
      else initial.delete(p);
    }
    const next = {
      ...o,
      activePhases: all.filter((p) => initial.has(p)),
      initialVisible: initial.has(all[0]),
    };
    if (
      next.initialVisible !== o.initialVisible ||
      JSON.stringify(next.activePhases) !== JSON.stringify(o.activePhases)
    ) {
      current = refer(current, next);
      changed.add(id);
    }
  }
  const visited = new Set(),
    pending = new Set(),
    invalid = new Set();
  function apply(id) {
    if (visited.has(id)) return !invalid.has(id);
    if (pending.has(id)) {
      errors.push(issue('PLACEMENT_CYCLE', '支撑或朝向关系存在循环，无法确定先后顺序。', [id]));
      invalid.add(id);
      return false;
    }
    pending.add(id);
    for (const r of rules.filter((r) => r.type === 'on' && resolveObject(scene, r.objectId)?.id === id)) {
      const dep = resolveObject(scene, r.targetId);
      if (dep && intents.has(dep.id) && !apply(dep.id)) invalid.add(id);
    }
    pending.delete(id);
    visited.add(id);
    if (invalid.has(id)) return false;
    const result = placeObject(current, intents.get(id), spec);
    if (!result.ok) {
      errors.push(...result.issues);
      invalid.add(id);
      return false;
    }
    const prior = resolveObject(current, id);
    if (JSON.stringify(result.object) !== JSON.stringify(prior)) {
      current = refer(current, result.object);
      changed.add(id);
    }
    return true;
  }
  for (const id of intents.keys()) apply(id);
  return { ok: !errors.length, scene: current, issues: errors, changedIds: [...changed] };
}
const repairable = new Set([
  'COLLISION',
  'FLOATING',
  'PENETRATION',
  'SUPPORT_OVERHANG',
  'WRONG_FACING',
  'OUT_OF_BOUNDS',
  'ROUTE_BLOCKED',
]);
export function proposeSpatialRepair(scene, spec, issues, { lockedIds = [], editableIds } = {}) {
  const item = issues.find((i) => repairable.has(i.code));
  if (!item) return { ok: false, scene, issues, changedIds: [] };
  // Prefer moving the reported obstruction over moving either endpoint of a route.
  const ids = item.code === 'ROUTE_BLOCKED' ? item.objectIds.slice(2) : item.objectIds;
  const key = (i) => JSON.stringify([i.code, [...i.objectIds].sort(), i.phase ?? '']);
  const before = new Set(issues.map(key));
  for (const id of ids) {
    const obj = resolveObject(scene, id);
    if (
      !obj ||
      isSceneAsset(obj) ||
      obj.locked ||
      obj.artistLocked ||
      lockedIds.includes(obj.id) ||
      (editableIds && !editableIds.includes(obj.id))
    )
      continue;
    // A parent/support or another route endpoint may depend on this edit. Always
    // score a whole-scene check and reject candidates introducing a new failure.
    const offsets = [[0, 0]];
    for (const distance of [0.5, 1, 2, 3])
      for (const d of [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
        [-1, -1],
        [1, 1],
        [-1, 1],
        [1, -1],
      ])
        offsets.push(d.map((v) => v * distance));
    for (const [dx, dz] of offsets) {
      const result = placeObject(
        scene,
        { id: obj.id, preferred: [obj.x + dx, obj.z + dz], searchRadius: 0 },
        spec,
      );
      if (!result.ok) continue;
      const candidate = refer(scene, result.object),
        report = checkScene(candidate, spec);
      if (!report.issues.some((i) => key(i) === key(item)) && report.issues.every((i) => before.has(key(i))))
        return { ok: true, scene: candidate, issues: report.issues, changedIds: [obj.id] };
    }
  }
  return { ok: false, scene, issues, changedIds: [] };
}
