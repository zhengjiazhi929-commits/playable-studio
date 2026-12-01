import { modelMount } from './spatial-geometry.mjs';
import { createHash } from 'node:crypto';
import { Euler, Matrix4, Quaternion, Vector3 } from 'three';

export function stableUuid(text) {
  const bytes = createHash('sha256').update(text).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 80;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export function cameraRotation(camera) {
  const frame = new Matrix4().lookAt(new Vector3(...camera.position), new Vector3(...camera.target), new Vector3(0, 1, 0));
  return new Quaternion().setFromRotationMatrix(frame).toArray();
}
export function eulerRotation(angles) {
  const [x, y, z] = angles.map(value => value * Math.PI / 180);
  return new Quaternion().setFromEuler(new Euler(x, y, z, 'YZX')).toArray();
}

const ref = __id__ => ({ __id__ });
const vec = ([x, y, z]) => ({ __type__: 'cc.Vec3', x, y, z });
const rgba = ([r, g, b]) => ({ __type__: 'cc.Color', r, g, b, a: 255 });

export function buildNativeScene(scene, sceneUuid) {
  const records = [
    { __type__: 'cc.SceneAsset', _name: 'Studio', _objFlags: 0, _native: '', scene: ref(1) },
    { __type__: 'cc.Scene', _name: 'Studio', _objFlags: 0, _parent: null, _children: [], _active: true,
      _components: [], _prefab: null, autoReleaseAssets: false, _id: sceneUuid }
  ];
  const put = record => records.push(record) - 1;
  function node(parent, name, key, position = [0, 0, 0], orientation = [0, 0, 0, 1]) {
    const [x, y, z, w] = orientation;
    const euler = new Euler().setFromQuaternion(new Quaternion(x, y, z, w), 'YZX');
    const id = put({ __type__: 'cc.Node', _name: name, _objFlags: 0, _parent: ref(parent), _children: [], _active: true,
      _components: [], _prefab: null, _lpos: vec(position), _lscale: vec([1, 1, 1]), _layer: 1073741824,
      _lrot: { __type__: 'cc.Quat', x, y, z, w }, _euler: vec([euler.x, euler.y, euler.z].map(rad => rad * 180 / Math.PI)),
      _id: stableUuid(sceneUuid + '/' + key) });
    records[parent]._children.push(ref(id));
    return id;
  }
  function component(owner, type, data) {
    const id = put({ __type__: type, _name: '', _objFlags: 0, node: ref(owner), _enabled: true,
      __prefab: null, _id: stableUuid(records[owner]._id + '/' + type), ...data });
    records[owner]._components.push(ref(id));
  }
  const stage = node(1, 'Studio Objects', 'objects');
  for (const item of scene.objects) {
    const slot = node(stage, item.name, 'slot/' + item.id, [item.x, item.engineTransform?.y ?? 0, item.z], eulerRotation(item.engineTransform?.euler || [0, item.rotation, 0]));
    if (item.engineTransform) records[slot]._lscale = vec(item.engineTransform.scale);
    records[slot]._active = item.initialVisible !== false;
    const visual = node(slot, 'Studio Visual', 'visual/' + item.id);
    const mount = modelMount(item.assetCard) || item.modelMount;
    if (mount) {
      records[visual]._lpos = vec(mount.position);
      records[visual]._lscale = vec(mount.scale);
    }
    const cube = node(visual, 'Placeholder', 'cube/' + item.id, [0, 0.5, 0]);
    component(cube, 'cc.MeshRenderer', {
      _materials: [{ __uuid__: '620b6bf3-0369-4560-837f-2a2c00b73c26', __expectedType__: 'cc.Material' }],
      _mesh: { __uuid__: '1263d74c-8167-4928-91a6-4e2672411f47@a804a', __expectedType__: 'cc.Mesh' }
    });
    for (const anchor of item.anchors) node(slot, anchor.name, 'anchor/' + anchor.id, anchor.position);
  }
  const camera = node(1, 'Main Camera', 'camera', scene.camera.position, cameraRotation(scene.camera));
  component(camera, 'cc.Camera', { _projection: 1, _fov: scene.camera.fov, _fovAxis: 0, _near: 0.05, _far: 1000,
    _clearFlags: 14, _color: rgba([223, 230, 221]), _depth: 1, _visibility: 1822425087,
    _rect: { __type__: 'cc.Rect', x: 0, y: 0, width: 1, height: 1 } });
  const light = node(1, 'Main Light', 'light', [0, 8, 0], eulerRotation(scene.light.euler));
  component(light, 'cc.DirectionalLight', { _color: rgba(scene.light.color), _illuminanceHDR: scene.light.illuminance,
    _illuminance: scene.light.illuminance, _illuminanceLDR: scene.light.illuminance / 38400,
    _staticSettings: ref(put({ __type__: 'cc.StaticLightSettings', _baked: false, _editorOnly: false, _bakeable: false, _castShadow: false })) });
  const ambient = put({ __type__: 'cc.AmbientInfo', _skyIllumHDR: 20000, _skyIllum: 20000 });
  const shadows = put({ __type__: 'cc.ShadowsInfo', _enabled: false });
  const sky = put({ __type__: 'cc.SkyboxInfo', _enabled: false });
  const fog = put({ __type__: 'cc.FogInfo', _enabled: false });
  records[1]._globals = ref(put({ __type__: 'cc.SceneGlobals', ambient: ref(ambient), shadows: ref(shadows), _skybox: ref(sky), fog: ref(fog) }));
  return records;
}
