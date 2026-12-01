import { modelMount } from './spatial-geometry.mjs';
import { Document, NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, KHRLightsPunctual } from '@gltf-transform/extensions';
import { copyToDocument, createDefaultPropertyResolver, unpartition } from '@gltf-transform/functions';
import { BoxGeometry } from 'three';
import { cameraRotation, eulerRotation } from './native.mjs';

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);
const limit = 32 * 1024 * 1024;
const unsupported = new Set(['KHR_draco_mesh_compression', 'EXT_meshopt_compression', 'KHR_meshopt_compression']);
const supported = new Set(ALL_EXTENSIONS.map(extension => extension.EXTENSION_NAME));
const shareable = new Set(['Accessor', 'Buffer', 'Mesh', 'Primitive', 'PrimitiveTarget', 'Texture', 'Material', 'Camera']);
const reject = message => { throw Object.assign(new Error(message), { code: 'INVALID_GLB', status: 422 }); };

export async function readModel(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 28 || bytes.byteLength > limit) reject('模型须为 32 MiB 以内的完整 GLB 文件。');
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.readUInt32LE() !== 0x46546c67 || data.readUInt32LE(4) !== 2 || data.readUInt32LE(8) !== data.length ||
      data.readUInt32LE(16) !== 0x4e4f534a) reject('GLB 文件头无效。');
  const end = 20 + data.readUInt32LE(12);
  if (end % 4 || end + 8 > data.length || data.readUInt32LE(end + 4) !== 0x004e4942 ||
      data.readUInt32LE(end) !== data.length - end - 8) reject('GLB 数据块长度无效。');
  let json;
  try { json = JSON.parse(data.toString('utf8', 20, end)); } catch { reject('GLB 的 JSON 块无效。'); }
  const records = ['buffers', 'images', 'bufferViews', 'accessors', 'nodes', 'meshes', 'scenes', 'skins', 'animations'];
  if (!json || typeof json !== 'object' || records.some(key => json[key] != null &&
      (!Array.isArray(json[key]) || json[key].length > 65536 || json[key].some(entry => !entry || typeof entry !== 'object')))) {
    reject('GLB 的资源表无效。');
  }
  if (json.asset?.version !== '2.0' || json.buffers?.length !== 1 || json.buffers[0].uri != null ||
      !Number.isSafeInteger(json.buffers[0].byteLength) || json.buffers[0].byteLength < 0 ||
      json.buffers[0].byteLength > data.length - end - 8 || json.images?.some(image => image.uri != null)) {
    reject('GLB 2.0 必须内嵌模型和纹理。');
  }
  for (const field of ['extensionsUsed', 'extensionsRequired']) {
    if (json[field] != null && !Array.isArray(json[field])) reject('GLB 扩展列表无效。');
  }
  for (const view of json.bufferViews || []) {
    const start = view.byteOffset ?? 0;
    if (view.buffer !== 0 || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(view.byteLength) ||
        view.byteLength < 1 || start + view.byteLength > json.buffers[0].byteLength) reject('GLB 缓冲区范围无效。');
  }
  for (const extension of [...(json.extensionsUsed || []), ...(json.extensionsRequired || [])]) {
    if (!supported.has(extension) || unsupported.has(extension)) reject('此 GLB 使用了暂不支持的扩展：' + extension);
  }
  const accessorSizes = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
  let components = 0;
  for (const accessor of json.accessors || []) {
    if (!Object.hasOwn(accessorSizes, accessor.type) || !Number.isSafeInteger(accessor.count) || accessor.count < 1) reject('GLB 顶点数据无效。');
    components += accessor.count * accessorSizes[accessor.type];
  }
  if (components > 16 * 1024 * 1024) reject('模型解码数据超过限制。');
  const nodes = json.nodes;
  if (!Array.isArray(nodes) || !nodes.length || nodes.length > 4096) reject('GLB 节点数无效。');
  const parented = new Set();
  for (const node of nodes) {
    if (node.children != null && !Array.isArray(node.children)) reject('GLB 节点子项无效。');
    for (const child of node.children || []) {
      if (!Number.isInteger(child) || !nodes[child] || parented.has(child)) reject('GLB 节点层级无效。');
      parented.add(child);
    }
  }
  const queue = nodes.map((node, index) => index).filter(index => !parented.has(index)).map(index => [index, 0]);
  let visited = 0;
  while (queue.length) {
    const [index, depth] = queue.pop();
    if (depth > 128) reject('GLB 节点嵌套过深。');
    visited++;
    for (const child of nodes[index].children || []) queue.push([child, depth + 1]);
  }
  if (visited !== nodes.length) reject('GLB 节点层级有循环。');
  let doc;
  try {
    doc = await io.readBinary(bytes);
    const scene = doc.getRoot().getDefaultScene() || doc.getRoot().listScenes()[0];
    let hasGeometry = false;
    scene?.traverse(node => {
      if (node.getMesh()?.listPrimitives().some(primitive => primitive.getAttribute('POSITION')?.getCount() >= 3)) hasGeometry = true;
    });
    if (!hasGeometry) reject('GLB 主场景缺少可见的网格。');
    return { doc, scene, sceneIndex: doc.getRoot().listScenes().indexOf(scene) };
  } catch (error) {
    if (error.code === 'INVALID_GLB') throw error;
    reject('GLB 场景无法解码：' + error.message);
  }
}

function placeholderMesh(doc, buffer) {
  const box = new BoxGeometry(1, 1, 1);
  const position = doc.createAccessor().setType('VEC3').setArray(box.attributes.position.array).setBuffer(buffer);
  const normal = doc.createAccessor().setType('VEC3').setArray(box.attributes.normal.array).setBuffer(buffer);
  const index = doc.createAccessor().setType('SCALAR').setArray(box.index.array).setBuffer(buffer);
  const material = doc.createMaterial('Placeholder').setBaseColorFactor([0.48, 0.62, 0.55, 1]).setMetallicFactor(0).setRoughnessFactor(0.85);
  return doc.createMesh('Placeholder').addPrimitive(doc.createPrimitive().setIndices(index)
    .setAttribute('POSITION', position).setAttribute('NORMAL', normal).setMaterial(material));
}

export async function composeScene(scene, title, models) {
  const doc = new Document();
  const root = doc.createScene(title);
  doc.getRoot().setDefaultScene(root);
  const buffer = doc.createBuffer();
  const camera = doc.createCamera('Main Camera').setType('perspective').setYFov(scene.camera.fov * Math.PI / 180).setZNear(0.05).setZFar(1000);
  root.addChild(doc.createNode('Main Camera').setCamera(camera).setTranslation(scene.camera.position).setRotation(cameraRotation(scene.camera)));
  const extension = doc.createExtension(KHRLightsPunctual);
  const light = extension.createLight('Main Light').setType('directional').setColor(scene.light.color.map(n => n / 255)).setIntensity(scene.light.illuminance);
  root.addChild(doc.createNode('Main Light').setRotation(eulerRotation(scene.light.euler)).setExtension(KHRLightsPunctual.EXTENSION_NAME, light));
  let placeholder;
  const resolvers = new Map();
  for (const item of scene.objects) {
    const slot = doc.createNode(item.name).setTranslation([item.x, item.engineTransform?.y ?? 0, item.z]).setRotation(eulerRotation(item.engineTransform?.euler || [0, item.rotation, 0]))
      .setScale(item.engineTransform?.scale || [1, 1, 1])
      .setExtras({ slotId: item.id, assetKey: item.assetKey, assetVersion: item.assetVersion });
    if (item.initialVisible !== false) root.addChild(slot);
    else {
      // glTF scenes do not expose a node-level active flag. Keep locked content in a separate scene.
      let deferred = doc.getRoot().listScenes().find(value => value !== root && value.getName() === 'Deferred phase assets');
      if (!deferred) deferred = doc.createScene('Deferred phase assets');
      deferred.addChild(slot);
    }
    slot.setExtras({...slot.getExtras(), ...(item.activePhases && {activePhases:item.activePhases})});
    const visual = doc.createNode('Studio Visual');
    const mount = modelMount(item.assetCard) || item.modelMount;
    if (mount) visual.setTranslation(mount.position).setScale(mount.scale);
    slot.addChild(visual);
    if (item.modelUrl) {
      const model = models.get(item.modelUrl);
      const source = model.doc;
      if (!resolvers.has(source)) {
        resolvers.set(source, createDefaultPropertyResolver(doc, source));
        for (const sourceExt of source.getRoot().listExtensionsUsed()) {
          const ext = doc.createExtension(sourceExt.constructor);
          if (sourceExt.isRequired()) ext.setRequired(true);
        }
      }
      const shared = resolvers.get(source);
      const local = createDefaultPropertyResolver(doc, source);
      const children = model.scene.listChildren();
      const props = copyToDocument(doc, source, [...children, ...source.getRoot().listAnimations()],
        prop => shareable.has(prop.propertyType) ? shared(prop) : local(prop));
      for (const child of children) visual.addChild(props.get(child));
    } else {
      placeholder ??= placeholderMesh(doc, buffer);
      visual.addChild(doc.createNode('Placeholder').setMesh(placeholder).setTranslation([0, 0.5, 0]));
    }
    for (const anchor of item.anchors) {
      slot.addChild(doc.createNode(anchor.name).setTranslation(anchor.position).setExtras({ anchorId: anchor.id }));
    }
  }
  await doc.transform(unpartition());
  return io.writeBinary(doc);
}
