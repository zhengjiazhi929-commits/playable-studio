import { modelMount } from '../../tools/scene/spatial-geometry.mjs';
import { problem } from '../../../core/errors.mjs';
import { eulerRotation } from '../../tools/scene/native.mjs';

const finite = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
const vector = (v, lo, hi, length = 3) =>
  Array.isArray(v) && v.length === length && v.every((x) => finite(x, lo, hi));
const record = (v) => v && typeof v === 'object' && !Array.isArray(v);

export function validCamera(c) {
  return (
    record(c) &&
    vector(c.position, -10000, 10000) &&
    vector(c.target, -10000, 10000) &&
    finite(c.fov, 1, 179) &&
    Math.hypot(...c.position.map((x, i) => x - c.target[i])) > 0.001
  );
}
export function validLight(l) {
  return (
    record(l) &&
    vector(l.euler, -3600, 3600) &&
    vector(l.color, 0, 255) &&
    l.color.every(Number.isInteger) &&
    finite(l.illuminance, 0, 1e7)
  );
}
function validateScene(state, local) {
  if (
    !state ||
    !Array.isArray(state.objects) ||
    state.objects.length !== local.objects.length ||
    !validCamera(state.camera) ||
    !validLight(state.light)
  )
    throw problem(409, '编辑器中的镜头、灯光或实例清单与项目不一致。');
  const byId = new Map(local.objects.map((o) => [o.id, o]));
  for (const obj of state.objects) {
    const known = byId.get(obj.id);
    if (
      !known ||
      known.assetKey !== obj.assetKey ||
      !finite(obj.x, -10000, 10000) ||
      !finite(obj.z, -10000, 10000) ||
      !finite(obj.rotation, -3600, 3600) ||
      !(obj.modelUrl === null || /^\/files\/[a-f0-9]{64}$/.test(obj.modelUrl)) ||
      (obj.modelUrl === null) !== (obj.assetVersion === null) ||
      (obj.modelUrl && typeof obj.assetVersion !== 'string') ||
      !Array.isArray(obj.anchors) ||
      obj.anchors.length !== known.anchors.length ||
      !known.anchors.every((anchor) =>
        obj.anchors.some((a) => a.id === anchor.id && vector(a.position, -10000, 10000)),
      ) ||
      (obj.engineTransform &&
        !(
          vector(obj.engineTransform.euler, -3600, 3600) &&
          finite(obj.engineTransform.y, -10000, 10000) &&
          vector(obj.engineTransform.scale, -10000, 10000)
        ))
    )
      throw problem(409, '引擎返回未经授权的实例、资源、锚点或变换。');
    byId.delete(obj.id);
  }
}

export function snapshot(value, project) {
  if (
    !value ||
    value.projectId !== project.id ||
    typeof value.engineVersion !== 'string' ||
    !value.engineVersion ||
    typeof value.scenePath !== 'string' ||
    !value.scenePath ||
    !Object.hasOwn(value, 'scene')
  )
    throw problem(502, '引擎未返回可验证的现场和版本。');
  if (value.scene !== null) validateScene(value.scene, project.scene);
  return value;
}

export function sameModelMount(actual, expected) {
  if (!actual || !expected) return !actual && !expected;
  const close = (values, target) => values.every((value, i) => Math.abs(value - target[i]) < 0.0001);
  return vector(actual.position, -10000, 10000) && vector(actual.scale, 0.000001, 10000) &&
    close(actual.position, expected.position) && close(actual.scale, expected.scale);
}

export function verifyModelMount(actual, expected) {
  const mount = modelMount(expected.assetCard) || expected.modelMount;
  if (mount && !sameModelMount(actual.modelMount, mount)) throw problem(409, '引擎实际模型校准与项目不一致。');
}

export function verifyApplied(scene, expected) {
  const close = (a, b) => Math.abs(a - b) < 0.015;
  const equalVector = (a, b) => a.length === b.length && a.every((v, i) => close(v, b[i]));
  const equalRotation = (a, b) => {
    const qa = eulerRotation(a),
      qb = eulerRotation(b);
    return Math.abs(qa.reduce((sum, v, i) => sum + v * qb[i], 0)) > 0.999999;
  };
  const cam = scene.camera,
    lamp = scene.light;
  if (
    !equalVector(cam.position, expected.camera.position) ||
    !equalVector(cam.target, expected.camera.target) ||
    !close(cam.fov, expected.camera.fov) ||
    !equalVector(lamp.color, expected.light.color) ||
    !equalRotation(lamp.euler, expected.light.euler) ||
    !close(lamp.illuminance, expected.light.illuminance)
  )
    throw problem(409, '引擎实际的镜头或灯光与提交的修改不一致。');
  const pose = (o) => o.engineTransform || { y: 0, euler: [0, o.rotation, 0], scale: [1, 1, 1] };
  for (const item of expected.objects) {
    const actual = scene.objects.find((o) => o.id === item.id),
      observed = pose(actual),
      wanted = pose(item);
    verifyModelMount(actual, item);
    if (item.initialVisible !== undefined && actual.initialVisible !== item.initialVisible)
      throw problem(409, '引擎实际开局可见性与场景规则不一致。');
    if (
      actual.modelUrl !== item.modelUrl ||
      actual.assetVersion !== item.assetVersion ||
      !close(actual.x, item.x) ||
      !close(actual.z, item.z) ||
      !close(observed.y, wanted.y) ||
      !equalVector(observed.scale, wanted.scale) ||
      !equalRotation(observed.euler, wanted.euler) ||
      !item.anchors.every((a) => equalVector(actual.anchors.find((n) => n.id === a.id).position, a.position))
    )
      throw problem(409, '现场实例与提交的局部修改不一致。');
  }
}
