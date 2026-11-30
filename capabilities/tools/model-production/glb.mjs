import { fixtureMaterials, fixtureGeometry } from './geometry.mjs';
import { hasMediaSignature } from './media-format.mjs';

export function encodeFixture(asset, partNames) {
  const groups = fixtureGeometry(asset, partNames);
  const materials = fixtureMaterials(asset);
  const doc = {
    asset: {
      version: '2.0',
      generator: 'Game Production · original local procedural fixture',
      extras: { productionMode: 'local-fixture', companyStyleApproved: false },
    },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: asset.name || asset.id || 'Asset', children: groups.map((_, i) => i + 1) }],
    meshes: [],
    materials: [],
    buffers: [],
    bufferViews: [],
    accessors: [],
  };
  const chunks = [];
  let offset = 0;
  const usedMaterials = new Map();
  function accessor(values, position) {
    const bytes = Buffer.alloc(values.length * 4);
    values.forEach((v, i) => bytes.writeFloatLE(v, i * 4));
    const view = doc.bufferViews.length;
    doc.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, target: 34962 });
    chunks.push(bytes);
    offset += bytes.length;
    const desc = {
      bufferView: view,
      byteOffset: 0,
      componentType: 5126,
      count: values.length / 3,
      type: 'VEC3',
    };
    if (position) {
      desc.min = [Infinity, Infinity, Infinity];
      desc.max = [-Infinity, -Infinity, -Infinity];
      values.forEach((v, i) => {
        const k = i % 3;
        desc.min[k] = Math.min(desc.min[k], v);
        desc.max[k] = Math.max(desc.max[k], v);
      });
    }
    doc.accessors.push(desc);
    return doc.accessors.length - 1;
  }
  groups.forEach((g, i) => {
    doc.nodes.push({
      name: g.name,
      mesh: i,
      ...(g.origin.some((v) => v !== 0) ? { translation: g.origin } : {}),
      extras: { part: g.name },
    });
    const primitives = [];
    for (const primitive of g.primitives.values()) {
      const pos = primitive.positions.map((v, i) => v - g.origin[i % 3]);
      if (!usedMaterials.has(primitive.material)) {
        const { name, pbrMetallicRoughness } = materials[primitive.material];
        usedMaterials.set(primitive.material, doc.materials.push({ name, pbrMetallicRoughness }) - 1);
      }
      primitives.push({
        attributes: { POSITION: accessor(pos, true), NORMAL: accessor(primitive.normals, false) },
        material: usedMaterials.get(primitive.material),
        mode: 4,
      });
    }
    doc.meshes.push({ name: g.name, primitives });
  });
  doc.buffers.push({ byteLength: offset });
  const json = Buffer.from(JSON.stringify(doc));
  const paddedJson = Buffer.alloc(Math.ceil(json.length / 4) * 4, 0x20);
  json.copy(paddedJson);
  const header = Buffer.alloc(20);
  header.write('glTF');
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(28 + paddedJson.length + offset, 8);
  header.writeUInt32LE(paddedJson.length, 12);
  header.write('JSON', 16);
  const binHeader = Buffer.alloc(8);
  binHeader.writeUInt32LE(offset);
  binHeader.writeUInt32LE(0x004e4942, 4);
  return Buffer.concat([header, paddedJson, binHeader, ...chunks]);
}

function parseGlb(bytes) {
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF' || bytes.readUInt32LE(4) !== 2)
    throw new Error('文件不是 glTF 2.0 二进制模型。');
  if (bytes.readUInt32LE(8) !== bytes.length) throw new Error('GLB 声明长度与实际文件长度不符。');
  let doc, binary;
  let offset = 12;
  while (offset < bytes.length) {
    if (bytes.length - offset < 8) throw new Error('GLB 数据块头不完整。');
    const size = bytes.readUInt32LE(offset),
      type = bytes.readUInt32LE(offset + 4);
    const next = offset + 8 + size;
    if (size % 4 || next > bytes.length) throw new Error('GLB 数据块长度或对齐无效。');
    const chunk = bytes.subarray(offset + 8, next);
    if (!doc) {
      if (type !== 0x4e4f534a) throw new Error('GLB 首个数据块必须是 JSON。');
      doc = JSON.parse(chunk.toString('utf8').trim());
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('GLB 场景清单无效。');
    } else if (type === 0x004e4942) {
      if (binary || offset !== 20 + bytes.readUInt32LE(12)) throw new Error('GLB 二进制数据块位置无效。');
      binary = chunk;
    } else if (type === 0x4e4f534a) throw new Error('GLB 中有重复的 JSON 数据块。');
    offset = next;
  }
  if (!doc || doc.asset?.version !== '2.0') throw new Error('缺少 glTF 2.0 场景清单。');
  return { doc, binary };
}

const integer = (v) => Number.isSafeInteger(v) && v >= 0;
const index = (items, i) => integer(i) && i < items.length;
const names = [
  ['body', 'base', 'frame', 'chassis', '主体', '外壳', '炉体', '箱体', '机身', '柜体'],
  ['door', 'ovendoor', '炉门', '箱门', '柜门', '门板', '烤箱门'],
  ['handle', '把手', '拉手'],
  ['lid', '盖子', '顶盖'],
  ['tray', '托盘', '烤盘'],
];
function equivalentPart(requested, actual) {
  const normalize = (n) =>
    String(n)
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[\s._-]/g, '');
  const req = normalize(requested),
    got = normalize(actual);
  if (req === got) return true;
  const aliases = names.find((entry) => entry.includes(req));
  if (!aliases) return false;
  const tokens = String(actual)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u);
  return aliases.includes(got) || tokens.some((token) => aliases.includes(token));
}
function decodeEmbedded(uri) {
  if (typeof uri !== 'string' || !/^data:[^,]*;base64,/i.test(uri)) return null;
  const base64 = uri.slice(uri.indexOf(',') + 1);
  if (!base64 || !/^[a-z0-9+/]+=*$/i.test(base64)) return null;
  return Buffer.from(base64, 'base64');
}

// Static hand-off validation. External dependencies must be packaged into the GLB before registration.
export function inspectGlb(bytes, asset = {}) {
  const issues = [],
    problems = [];
  const evidence = {
    format: 'GLB 2.0',
    nodeCount: 0,
    meshCount: 0,
    materialCount: 0,
    primitiveCount: 0,
    parts: [],
    externalReferences: 0,
  };
  const fail = (code, message, stage) => {
    if (!issues.includes(message)) {
      issues.push(message);
      problems.push({ code, message, stage });
    }
  };
  try {
    const { doc, binary } = parseGlb(Buffer.from(bytes));
    const {
      nodes = [],
      meshes = [],
      materials = [],
      scenes = [],
      buffers = [],
      bufferViews = [],
      accessors = [],
      images = [],
      textures = [],
      samplers = [],
    } = doc;
    for (const list of [
      nodes,
      meshes,
      materials,
      scenes,
      buffers,
      bufferViews,
      accessors,
      images,
      textures,
      samplers,
    ]) {
      if (!Array.isArray(list)) throw new Error('模型清单字段类型错误。');
    }
    evidence.nodeCount = nodes.length;
    evidence.meshCount = meshes.length;
    evidence.materialCount = materials.length;
    const bufferData = buffers.map((buf, i) => {
      let source = null;
      if (buf.uri !== undefined) {
        source = decodeEmbedded(buf.uri);
        if (!source) {
          evidence.externalReferences++;
          fail('external_buffer', '模型引用了未打包的外部网格数据。', 'model');
        }
      } else if (i === 0) source = binary;
      if (!source || !integer(buf.byteLength) || buf.byteLength < 1 || source.length < buf.byteLength)
        fail('buffer_size', '模型网格数据缺失或截断。', 'model');
      return source;
    });
    const validView = (i) => {
      if (!index(bufferViews, i)) return false;
      const view = bufferViews[i],
        start = view.byteOffset ?? 0;
      return (
        index(buffers, view.buffer) &&
        integer(start) &&
        integer(view.byteLength) &&
        view.byteLength > 0 &&
        bufferData[view.buffer] &&
        start + view.byteLength <= buffers[view.buffer].byteLength
      );
    };
    bufferViews.forEach((_, i) => {
      if (!validView(i)) fail('buffer_view', '模型数据片段缺失或超出缓冲区。', 'model');
    });
    function validAccessor(i, positions = false) {
      if (!index(accessors, i)) return false;
      const ac = accessors[i],
        components = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 }[ac.type],
        stride = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 }[ac.componentType],
        offset = ac.byteOffset ?? 0;
      if (
        !components ||
        !stride ||
        !integer(ac.count) ||
        ac.count < 1 ||
        !integer(offset) ||
        !validView(ac.bufferView)
      )
        return false;
      if (positions && (ac.type !== 'VEC3' || ac.componentType !== 5126)) return false;
      const view = bufferViews[ac.bufferView],
        bytesPer = components * stride,
        step = view.byteStride ?? bytesPer;
      return (
        integer(step) && step >= bytesPer && offset + (ac.count - 1) * step + bytesPer <= view.byteLength
      );
    }
    const checkedPositions = new Map();
    function positionsOK(i) {
      if (checkedPositions.has(i)) return checkedPositions.get(i);
      let ok = validAccessor(i, true);
      if (ok) {
        const ac = accessors[i],
          view = bufferViews[ac.bufferView],
          step = view.byteStride ?? 12;
        const data = bufferData[view.buffer],
          start = (view.byteOffset ?? 0) + (ac.byteOffset ?? 0);
        ok = !ac.sparse && start % 4 === 0 && step % 4 === 0;
        const min = [Infinity, Infinity, Infinity],
          max = [-Infinity, -Infinity, -Infinity];
        for (let v = 0; ok && v < ac.count; v++) {
          for (let k = 0; k < 3; k++) {
            const value = data.readFloatLE(start + v * step + k * 4);
            if (!Number.isFinite(value)) {
              ok = false;
              break;
            }
            min[k] = Math.min(min[k], value);
            max[k] = Math.max(max[k], value);
          }
        }
        ok = ok && ac.count >= 3 && min.some((lo, k) => lo < max[k]);
      }
      checkedPositions.set(i, ok);
      return ok;
    }
    const checkedIndices = new Map();
    function indicesOK(i, vertexCount) {
      if (!validAccessor(i)) return false;
      const key = i + ':' + vertexCount;
      if (checkedIndices.has(key)) return checkedIndices.get(key);
      const ac = accessors[i],
        view = bufferViews[ac.bufferView],
        data = bufferData[view.buffer];
      const stride = { 5121: 1, 5123: 2, 5125: 4 }[ac.componentType],
        start = (view.byteOffset ?? 0) + (ac.byteOffset ?? 0);
      let ok = ac.type === 'SCALAR' && !!stride && start % stride === 0 && !ac.sparse && !view.byteStride;
      for (let n = 0; ok && n < ac.count; n++)
        if (data.readUIntLE(start + n * stride, stride) >= vertexCount) ok = false;
      checkedIndices.set(key, ok);
      return ok;
    }
    const usableImages = images.map((img) => {
      let data, mime;
      if (img.uri !== undefined) {
        data = decodeEmbedded(img.uri);
        if (!data) {
          evidence.externalReferences++;
          fail('external_image', '材质引用了未打包的外部贴图。', 'import');
          return false;
        }
        mime = img.uri.slice(5, img.uri.indexOf(';'));
      } else if (validView(img.bufferView)) {
        const view = bufferViews[img.bufferView],
          start = view.byteOffset ?? 0;
        data = bufferData[view.buffer].subarray(start, start + view.byteLength);
        mime = img.mimeType;
      }
      if (!data) {
        fail('missing_image', '材质贴图的内嵌数据缺失。', 'import');
        return false;
      }
      if (
        !['image/png', 'image/jpeg', 'image/webp', 'image/ktx2'].includes(mime) ||
        !hasMediaSignature(data, mime)
      ) {
        fail('invalid_image', '内嵌贴图的数据与声明的图像格式不符。', 'import');
        return false;
      }
      return true;
    });
    textures.forEach((tex) => {
      const source =
        tex.source ?? tex.extensions?.KHR_texture_basisu?.source ?? tex.extensions?.EXT_texture_webp?.source;
      if (!index(images, source) || !usableImages[source])
        fail('texture_source', '模型材质找不到有效的贴图源。', 'import');
      if (tex.sampler !== undefined && !index(samplers, tex.sampler))
        fail('texture_sampler', '模型贴图采样配置无效。', 'import');
    });
    for (const mat of materials) {
      const p = mat.pbrMetallicRoughness;
      const maps = [
        p?.baseColorTexture,
        p?.metallicRoughnessTexture,
        mat.normalTexture,
        mat.occlusionTexture,
        mat.emissiveTexture,
      ].filter(Boolean);
      if (maps.some((t) => !index(textures, t.index)))
        fail('material_texture', '材质未绑定有效贴图。', 'import');
    }
    const scene = doc.scene ?? 0;
    if (!index(scenes, scene) || !Array.isArray(scenes[scene].nodes) || !scenes[scene].nodes.length)
      fail('missing_scene', '模型没有可加载的默认场景。', 'model');
    const visited = new Set(),
      namedParts = new Map();
    const requiredParts = asset.parts ?? [];
    const wholeModel =
      requiredParts.length === 1 && /^(body|whole|main|主体|整体|主模型)$/iu.test(requiredParts[0]);
    let firstMesh;
    function visit(i, chain, depth, inheritedPart) {
      if (!index(nodes, i) || chain.has(i) || depth > 180) {
        fail('node_reference', '场景节点引用无效、过深或形成环路。', 'model');
        return false;
      }
      if (visited.has(i)) {
        fail('node_reused', '场景节点拥有重复父级。', 'model');
        return false;
      }
      visited.add(i);
      chain.add(i);
      const n = nodes[i];
      const required = n.name && requiredParts.find((part) => equivalentPart(part, n.name));
      const owner = required ? { required, node: n.name, nodeIndex: i } : inheritedPart;
      for (const [field, length] of [
        ['translation', 3],
        ['rotation', 4],
        ['scale', 3],
        ['matrix', 16],
      ]) {
        if (
          n[field] !== undefined &&
          (!Array.isArray(n[field]) || n[field].length !== length || !n[field].every(Number.isFinite))
        )
          fail('node_transform', '场景节点的变换数据无效。', 'model');
      }
      if (n.mesh !== undefined) {
        if (
          !index(meshes, n.mesh) ||
          !Array.isArray(meshes[n.mesh].primitives) ||
          !meshes[n.mesh].primitives.length
        )
          fail('missing_mesh', '场景节点引用了空网格。', 'model');
        else {
          firstMesh ??= { node: n.name || 'node-' + i, nodeIndex: i };
          if (owner && !namedParts.has(owner.required)) namedParts.set(owner.required, owner);
          for (const p of meshes[n.mesh].primitives) {
            evidence.primitiveCount++;
            if (!positionsOK(p.attributes?.POSITION))
              fail('geometry', '网格缺少可读取的顶点位置；请导出未压缩 GLB。', 'model');
            if (
              p.indices !== undefined &&
              !indicesOK(p.indices, accessors[p.attributes?.POSITION]?.count ?? 0)
            )
              fail('indices', '网格索引数据无效。', 'model');
            if (!index(materials, p.material)) fail('missing_material', '网格未绑定正式材质。', 'import');
          }
        }
      }
      if (n.children !== undefined && !Array.isArray(n.children))
        fail('children', '场景节点的子节点列表无效。', 'model');
      for (const child of Array.isArray(n.children) ? n.children : []) {
        visit(child, chain, depth + 1, owner);
      }
      chain.delete(i);
    }
    for (const root of scenes[scene]?.nodes ?? []) visit(root, new Set(), 0);
    if (evidence.primitiveCount === 0) fail('empty_geometry', '场景中没有可渲染网格。', 'model');
    for (const required of requiredParts) {
      const match = namedParts.get(required) ?? (wholeModel ? firstMesh : undefined);
      if (!match) fail('missing_part', '缺少独立可渲染部件「' + required + '」。', 'segment');
      else evidence.parts.push({ required, ...match });
    }
  } catch (error) {
    fail('invalid_glb', 'GLB 读取失败：' + error.message, 'model');
  }
  return { ok: !issues.length, issues, problems, evidence };
}
