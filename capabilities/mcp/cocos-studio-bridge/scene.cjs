'use strict';
const { createHash } = require('node:crypto');
const { deflateSync } = require('node:zlib');
module.paths.push(require('node:path').join(Editor.App.path, 'node_modules'));

const vec = (p) => [p.x, p.y, p.z];
const color = (c) => [c.r, c.g, c.b];
const META = '__StudioBindings__';
const PROJECT_ROOT_PREFIX = 'Game Production ';
const cubeId = '1263d74c-8167-4928-91a6-4e2672411f47@a804a';
const materialId = '620b6bf3-0369-4560-837f-2a2c00b73c26';
const finiteVec = (v, lo = -10000, hi = 10000) =>
  Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(n) && n >= lo && n <= hi);
function conflict(message) {
  throw Object.assign(Error(message), { code: 'VERSION_CONFLICT' });
}
function collect(node, list = []) {
  list.push(node);
  for (const child of node.children) collect(child, list);
  return list;
}
function load(cc, uuid, type) {
  return new Promise((resolve, reject) =>
    cc.assetManager.loadAny({ uuid, type }, (err, asset) => {
      if (err || !(asset instanceof type)) reject(err || Error('引擎资源类型不匹配。'));
      else resolve(asset);
    }),
  );
}
function revision(scene, cc) {
  const hash = createHash('sha256');
  for (const n of collect(scene)) {
    const components = n.components.map((c) => {
      const entry = [cc.js.getClassName(c), c.enabled];
      if (c instanceof cc.MeshRenderer)
        entry.push(
          c.mesh?.uuid,
          c.sharedMaterials.map((m) => m?.uuid),
        );
      if (c instanceof cc.Camera)
        entry.push(c.fov, c.near, c.far, c.projection, c.visibility, c.clearFlags);
      if (c instanceof cc.DirectionalLight) entry.push(color(c.color), c.illuminance);
      return entry;
    });
    hash.update(
      JSON.stringify([
        n.uuid,
        n.parent?.uuid,
        n.name,
        n.active,
        n.layer,
        vec(n.position),
        [...vec(n.rotation), n.rotation.w],
        vec(n.scale),
        components,
      ]),
    );
  }
  return hash.digest('hex');
}
function bindings(root, cc) {
  const marker = root.getChildByName(META)?.children[0];
  if (!marker) throw Error('项目节点缺少模型与镜头绑定。');
  const meta = JSON.parse(Buffer.from(marker.name, 'base64url').toString('utf8'));
  const index = new Map(collect(root).map((n) => [n.uuid, n]));
  const node = (id) => {
    const n = index.get(id);
    if (!n) throw Error('场景缺少已绑定的节点。');
    return n;
  };
  const camera = node(meta.camera).getComponent(cc.Camera),
    light = node(meta.light).getComponent(cc.DirectionalLight);
  if (!camera || !light) throw Error('缺少项目主镜头或主光源。');
  return { marker, meta, node, camera, light };
}
function projectRoot(scene, projectId) {
  return scene.getChildByName(PROJECT_ROOT_PREFIX + projectId) || scene.getChildByName('Art Studio ' + projectId);
}
const near = (values, target) => values.every((v, i) => Math.abs(v - target[i]) < 1e-5);
const identityRotation = node => vec(node.eulerAngles).every(a => Math.abs(Math.sin(a * Math.PI / 360)) < 1e-5);
const identityPose = n => identityRotation(n) && near(vec(n.position), [0,0,0]) && near(vec(n.scale), [1,1,1]);
function read(projectId) {
  const cc = require('cc'),
    current = cc.director.getScene();
  if (!current) throw Error('请打开已保存的 3D 场景。');
  const root = projectRoot(current, projectId);
  const base = { sceneUuid: current.uuid, engineVersion: revision(current, cc) };
  if (!root) return { ...base, scene: null, lastRequestId: null };
  if (!identityPose(root) || !root.activeInHierarchy) conflict('场景根节点已偏离工作台坐标系。');
  const { meta, node, camera, light } = bindings(root, cc);
  const location = vec(camera.node.worldPosition),
    direction = vec(camera.node.forward);
  const objects = meta.scene.objects.map((item) => {
    const slot = node(meta.slots[item.id]),
      p = slot.position,
      euler = vec(slot.eulerAngles);
    const ref = meta.visuals[item.id],
      mount = node(ref.mount),
      calibrated = ref.calibrated ? node(ref.calibrated) : mount,
      visual = node(ref.node);
    if (
      slot.parent !== root ||
      mount.parent !== slot ||
      (calibrated !== mount && calibrated.parent !== mount) || visual.parent !== calibrated ||
      !visual.active || !mount.active || !calibrated.active ||
      (item.initialVisible === undefined && !visual.activeInHierarchy) ||
      (item.modelMount && (!identityPose(mount) || !identityRotation(calibrated))) ||
      renderIdentity(visual, cc) !== ref.meshes ||
      (ref.prefab && visual.prefab?.asset?.uuid && visual.prefab.asset.uuid !== ref.prefab)
    )
      conflict('正式外观、模型网格或挂点已被替换，请先重新绑定资产：' + item.id);
    return {
      ...item,
      ...(item.initialVisible !== undefined && {initialVisible: slot.active}),
      ...(item.modelMount && {modelMount:{position:vec(calibrated.position),scale:vec(calibrated.scale)}}),
      x: p.x,
      z: p.z,
      rotation: euler[1],
      engineTransform: { y: p.y, euler, scale: vec(slot.scale) },
      anchors: item.anchors.map((a) => ({ ...a, position: vec(node(meta.anchors[a.id]).position) })),
    };
  });
  return {
    ...base,
    lastRequestId: meta.requestId,
    scene: {
      ...meta.scene,
      objects,
      camera: {
        position: location,
        target: location.map((n, i) => n + direction[i] * meta.cameraDistance),
        fov: camera.fov,
      },
      light: {
        euler: vec(light.node.eulerAngles),
        illuminance: light.illuminance,
        color: color(light.color),
      },
    },
  };
}
// Node UUIDs and imported mesh UUIDs identify the actual geometry; material overrides remain editable.
function renderIdentity(model, cc) {
  const meshes = [];
  for (const n of collect(model)) {
    for (const renderer of n.getComponents(cc.MeshRenderer)) {
      const uuid = renderer.mesh?.uuid;
      if (!uuid) conflict('模型缺少有效的网格。');
      meshes.push([n.uuid, uuid]);
    }
  }
  if (!meshes.length) conflict('模型缺少可渲染的网格。');
  return JSON.stringify(meshes.sort((a, b) => a[0].localeCompare(b[0])));
}
function child(cc, parent, name) {
  const n = new cc.Node(name);
  parent.addChild(n);
  return n;
}
function cameraSettings(cc, component, settings) {
  component.node.setWorldPosition(new cc.Vec3(...settings.position));
  component.node.lookAt(new cc.Vec3(...settings.target));
  component.fov = settings.fov;
  return Math.hypot(...settings.position.map((n, i) => n - settings.target[i]));
}
function lightSettings(cc, l, settings) {
  l.node.setRotationFromEuler(...settings.euler);
  l.color = new cc.Color(...settings.color, 255);
  l.illuminance = settings.illuminance;
}
function makeRoot(cc, id, s) {
  const root = new cc.Node(PROJECT_ROOT_PREFIX + id);
  const meta = {
    scene: s,
    slots: Object.create(null),
    anchors: Object.create(null),
    visuals: Object.create(null),
    camera: '',
    light: '',
    cameraDistance: 1,
    requestId: '',
  };
  for (const item of s.objects) {
    const slot = child(cc, root, item.name);
    meta.slots[item.id] = slot.uuid;
    slot.active = item.initialVisible !== false;
    slot.setPosition(item.x, item.engineTransform?.y ?? 0, item.z);
    slot.setRotationFromEuler(...(item.engineTransform?.euler || [0, item.rotation, 0]));
    slot.setScale(...(item.engineTransform?.scale || [1, 1, 1]));
    child(cc, slot, 'Studio Visual');
    for (const a of item.anchors) {
      const anchor = child(cc, slot, a.name);
      anchor.setPosition(...a.position);
      meta.anchors[a.id] = anchor.uuid;
    }
  }
  const camera = child(cc, root, 'Studio Camera').addComponent(cc.Camera);
  meta.camera = camera.node.uuid;
  meta.cameraDistance = cameraSettings(cc, camera, s.camera);
  camera.near = 0.05;
  camera.far = 1000;
  const light = child(cc, root, 'Studio Light').addComponent(cc.DirectionalLight);
  light.node.setPosition(0, 8, 0);
  meta.light = light.node.uuid;
  lightSettings(cc, light, s.light);
  const store = child(cc, root, META);
  store.active = false;
  child(cc, store, Buffer.from(JSON.stringify(meta)).toString('base64url'));
  return root;
}
function validate(s, patch, appearances) {
  if (
    !s ||
    !Array.isArray(s.objects) ||
    s.objects.length > 96 ||
    !Array.isArray(appearances) ||
    !Array.isArray(patch?.changes ?? [])
  )
    throw Error('实例参数无效。');
  const unique = new Set(s.objects.map((o) => o.id));
  if (
    unique.size !== s.objects.length ||
    s.objects.some(
      (o) =>
        typeof o.id !== 'string' ||
        !Number.isFinite(o.x) ||
        !Number.isFinite(o.z) ||
        !Number.isFinite(o.rotation) ||
        !Array.isArray(o.anchors) ||
        o.anchors.some((a) => !finiteVec(a.position)),
    )
  )
    throw Error('插槽或锚点参数无效。');
  for (const item of [...s.objects, ...appearances]) {
    if (item.initialVisible !== undefined && typeof item.initialVisible !== 'boolean') throw Error('实例可见性无效。');
    if (item.modelMount != null && (!finiteVec(item.modelMount.position) ||
        !finiteVec(item.modelMount.scale, 0.000001, 10000))) throw Error('模型校准无效。');
  }
  for (const list of [appearances, patch.changes || []]) {
    if (list.some((v) => !unique.has(v.id)) || new Set(list.map((v) => v.id)).size !== list.length)
      throw Error('无效或重复的修改对象。');
  }
  for (const c of patch.changes || []) {
    if (
      Object.keys(c).some(
        (k) =>
          k !== 'id' &&
          (!['x', 'y', 'z', 'rotation'].includes(k) ||
            !Number.isFinite(c[k]) ||
            Math.abs(c[k]) > (k === 'rotation' ? 3600 : 100)),
      )
    )
      throw Error('位置或角度无效。');
  }
  const camera = { ...s.camera, ...patch.camera },
    light = { ...s.light, ...patch.light };
  if (
    !finiteVec(camera.position) ||
    !finiteVec(camera.target) ||
    !Number.isFinite(camera.fov) ||
    camera.fov < 1 ||
    camera.fov > 179 ||
    Math.hypot(...camera.position.map((v, i) => v - camera.target[i])) < 0.001 ||
    !finiteVec(light.color, 0, 255) ||
    !finiteVec(light.euler, -3600, 3600) ||
    !Number.isFinite(light.illuminance) ||
    light.illuminance < 0
  )
    throw Error('镜头或灯光参数无效。');
}
async function edit(projectId, sceneUuid, expectedVersion, command, prefabs) {
  const cc = require('cc'),
    { initialize, patch, appearances, requestId } = command;
  const before = read(projectId);
  if (before.sceneUuid !== sceneUuid || before.engineVersion !== expectedVersion)
    conflict('当前引擎现场已变化。');
  if (Boolean(initialize) === Boolean(before.scene)) conflict('建场状态已变化。');
  const s = before.scene || initialize;
  validate(s, patch, appearances);
  const items = initialize ? s.objects : appearances;
  const prepared = new Map();
  const assets = new Map();
  const cached = (uuid, type) => {
    if (!assets.has(uuid)) assets.set(uuid, load(cc, uuid, type));
    return assets.get(uuid);
  };
  let newRoot;
  try {
    for (const item of items) {
      if (!initialize && s.objects.find(o => o.id === item.id).modelUrl === item.modelUrl) continue;
      let n;
      if (item.modelUrl) {
        const uuid = prefabs[item.modelUrl];
        if (!uuid) throw Error('正式模型缺少已导入的预制体。');
        n = cc.instantiate(await cached(uuid, cc.Prefab));
        n.name = 'Studio Model';
      } else {
        const mesh = await cached(cubeId, cc.Mesh),
          material = await cached(materialId, cc.Material);
        n = new cc.Node('Placeholder');
        n.setPosition(0, 0.5, 0);
        const renderer = n.addComponent(cc.MeshRenderer);
        renderer.mesh = mesh;
        renderer.setSharedMaterial(material, 0);
      }
      const meshes = renderIdentity(n, cc);
      prepared.set(item.id, { node: n, meshes });
    }
    const current = cc.director.getScene();
    if (!current || current.uuid !== sceneUuid || revision(current, cc) !== expectedVersion)
      conflict('载入资源期间现场已发生更改。');
    const root = initialize
      ? (newRoot = makeRoot(cc, projectId, s))
      : projectRoot(current, projectId);
    const { meta, node, camera, light, marker } = bindings(root, cc);
    const mounts = items.map((item) => {
      const mount = node(meta.slots[item.id]).getChildByName('Studio Visual');
      if (!mount) throw Error('对应的外观挂点已移除。');
      return { item, mount };
    });
    const moves = (patch.changes || []).map((c) => [node(meta.slots[c.id]), c]);
    for (const { item, mount } of mounts) {
      const prior = meta.visuals[item.id];
      const model = prepared.get(item.id);
      let calibrated = prior?.calibrated ? node(prior.calibrated) : mount;
      if (item.modelMount && calibrated === mount) calibrated = child(cc, mount, 'Studio Calibration');
      if (calibrated !== mount) {
        calibrated.setPosition(...(item.modelMount?.position || [0,0,0]));
        calibrated.setScale(...(item.modelMount?.scale || [1,1,1]));
      }
      if (item.initialVisible !== undefined) node(meta.slots[item.id]).active = item.initialVisible;
      if (model) {
        if (prior) {
          const old = node(prior.node);
          old.removeFromParent();
          old.destroy();
        }
        calibrated.addChild(model.node);
        prepared.delete(item.id);
        meta.visuals[item.id] = { mount:mount.uuid, node:model.node.uuid, meshes:model.meshes,
          prefab:prefabs[item.modelUrl] || null, calibrated:calibrated === mount ? null : calibrated.uuid };
      } else if (prior && calibrated !== mount && !prior.calibrated) {
        const existing = node(prior.node);
        existing.removeFromParent();
        calibrated.addChild(existing);
        prior.calibrated = calibrated.uuid;
      }
      const o = meta.scene.objects.find((v) => v.id === item.id);
      o.modelUrl = item.modelUrl;
      o.assetVersion = item.assetVersion;
      if (item.modelMount) o.modelMount = item.modelMount;
      else delete o.modelMount;
      if (item.initialVisible !== undefined) o.initialVisible = item.initialVisible;
    }
    for (const [slot, c] of moves) {
      const p = slot.position;
      slot.setPosition(c.x ?? p.x, c.y ?? p.y, c.z ?? p.z);
      if (c.rotation !== undefined) {
        const e = slot.eulerAngles;
        slot.setRotationFromEuler(e.x, c.rotation, e.z);
      }
    }
    if (patch.camera) meta.cameraDistance = cameraSettings(cc, camera, { ...s.camera, ...patch.camera });
    if (patch.light) lightSettings(cc, light, { ...s.light, ...patch.light });
    meta.requestId = requestId;
    marker.name = Buffer.from(JSON.stringify(meta)).toString('base64url');
    if (newRoot) {
      current.addChild(newRoot);
      newRoot = null;
    }
  } finally {
    for (const unused of prepared.values()) unused.node.destroy();
    newRoot?.destroy();
  }
}
function chunk(tag, data) {
  const name = Buffer.from(tag);
  let crc = 0xffffffff;
  for (const b of Buffer.concat([name, data])) {
    crc ^= b;
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  const header = Buffer.alloc(8),
    tail = Buffer.alloc(4);
  header.writeUInt32BE(data.length);
  name.copy(header, 4);
  tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([header, data, tail]);
}
function png(width, height, pixels) {
  const row = width * 4,
    bytes = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength),
    raw = Buffer.alloc((row + 1) * height);
  for (let y = 0; y < height; y++)
    bytes.copy(raw, y * (row + 1) + 1, (height - 1 - y) * row, (height - y) * row);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
function capture(projectId, expectedVersion, sceneUuid) {
  const cc = require('cc'),
    s = cc.director.getScene();
  if (!s || s.uuid !== sceneUuid || revision(s, cc) !== expectedVersion) conflict('截图前场景已经变化。');
  const root = projectRoot(s, projectId);
  if (!root) throw Error('场景中缺少地编镜头。');
  const { camera } = bindings(root, cc),
    w = 640,
    h = 360,
    previous = camera.targetTexture,
    rt = new cc.RenderTexture();
  try {
    rt.reset({ width: w, height: h });
    camera.targetTexture = rt;
    if (!camera.camera || !camera.enabledInHierarchy) throw Error('目标镜头尚未激活。');
    camera.camera.update(true);
    cc.director.root.pipeline.render([camera.camera]);
    const pixels = rt.readPixels(0, 0, w, h);
    if (!pixels || pixels.byteLength !== w * h * 4) throw Error('目标镜头未产生像素。');
    return { dataUrl: 'data:image/png;base64,' + png(w, h, pixels).toString('base64') };
  } finally {
    camera.targetTexture = previous;
    rt.destroy();
  }
}
exports.methods = { read, edit, capture };
exports.load = () => {};
exports.unload = () => {};
