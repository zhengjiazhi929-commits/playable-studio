import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Matrix4 } from 'three';
import { problem } from '../../../core/errors.mjs';
import { readModel } from '../scene/portable.mjs';

const run = promisify(execFile);
let activeBlenderProbes = 0;
const probeScript = fileURLToPath(new URL('./probe-character-rig.py', import.meta.url));
const requireValid = (condition, message) => { if (!condition) throw new Error(message); };

// The glTF reader may drop an out-of-range optional reference or de-duplicate a
// joint. Check the source references as well, so a broken skin is not a static asset.
function checkReferences(bytes) {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const doc = JSON.parse(data.toString('utf8', 20, 20 + data.readUInt32LE(12)));
  const ref = (list, index) => Number.isInteger(index) && index >= 0 && index < (list?.length || 0);
  for (const node of doc.nodes) {
    if (node.skin !== undefined) requireValid(ref(doc.skins, node.skin), '角色节点引用了不存在的蒙皮。');
  }
  for (const skin of doc.skins || []) {
    requireValid(Array.isArray(skin.joints) && skin.joints.length && skin.joints.every(i => ref(doc.nodes, i)) &&
      new Set(skin.joints).size === skin.joints.length, '蒙皮关节列表含无效或重复引用。');
    if (skin.skeleton !== undefined) requireValid(ref(doc.nodes, skin.skeleton), '蒙皮骨架根节点不存在。');
    if (skin.inverseBindMatrices !== undefined) requireValid(ref(doc.accessors, skin.inverseBindMatrices), '找不到逆绑定矩阵。');
  }
}

function checkSkin(skin, sceneNodes) {
  const joints = skin.listJoints();
  requireValid(joints.length && joints.every(j => sceneNodes.has(j)), '蒙皮引用了主场景之外或不存在的关节。');
  const matrices = skin.getInverseBindMatrices();
  if (matrices) {
    requireValid(matrices.getType() === 'MAT4' && matrices.getComponentType() === 5126 &&
      matrices.getCount() >= joints.length && matrices.getArray().every(Number.isFinite), '关节的逆绑定矩阵无效。');
    const matrix = new Matrix4(), values = matrices.getArray();
    for (let i = 0; i < joints.length; i++)
      requireValid(matrix.fromArray(values, 16 * i).determinant() !== 0, '关节的逆绑定矩阵不可逆。');
  }
  return joints;
}

function checkTriangleGeometry(primitive, positions) {
  const mode = primitive.getMode(), indices = primitive.getIndices();
  const count = positions.getCount(), elements = indices?.getCount() ?? count;
  requireValid([4, 5, 6].includes(mode) && elements >= 3 && (mode !== 4 || elements % 3 === 0),
    '角色蒙皮网格没有可绘制的三角面。');
  if (indices) {
    requireValid(indices.getType() === 'SCALAR' && !indices.getNormalized() &&
      [5121, 5123, 5125].includes(indices.getComponentType()) && indices.getArray().every(i => i < count),
      '角色蒙皮网格引用了无效顶点。');
  }
  const index = i => indices ? indices.getScalar(i) : i;
  const a = [], b = [], c = [];
  for (let i = 2; i < elements; i += mode === 4 ? 3 : 1) {
    positions.getElement(index(mode === 6 ? 0 : i - 2), a);
    positions.getElement(index(i - 1), b);
    positions.getElement(index(i), c);
    const x = b[0] - a[0], y = b[1] - a[1], z = b[2] - a[2];
    const u = c[0] - a[0], v = c[1] - a[1], w = c[2] - a[2];
    if (y * w !== z * v || z * u !== x * w || x * v !== y * u) return;
  }
  throw new Error('角色蒙皮网格的三角面全部退化。');
}

function inspectWeights(primitive, joints, usedJoints) {
  const position = primitive.getAttribute('POSITION');
  requireValid(position?.getType() === 'VEC3' && position.getCount() >= 3 &&
    position.getArray().every(Number.isFinite), '蒙皮网格缺少有效的顶点。');
  checkTriangleGeometry(primitive, position);
  const semantics = primitive.listSemantics();
  const sets = semantics.filter(s => /^JOINTS_\d+$/.test(s)).length;
  requireValid(sets && sets === semantics.filter(s => /^WEIGHTS_\d+$/.test(s)).length, '蒙皮网格缺少配套的关节索引与权重。');
  const count = position.getCount();
  const attributes = [];
  for (let s = 0; s < sets; s++) {
    const indices = primitive.getAttribute('JOINTS_' + s);
    const weights = primitive.getAttribute('WEIGHTS_' + s);
    requireValid(indices?.getType() === 'VEC4' && !indices.getNormalized() &&
      [5121, 5123].includes(indices.getComponentType()) && indices.getCount() === count, '关节索引通道格式或长度无效。');
    requireValid(weights?.getType() === 'VEC4' && weights.getCount() === count &&
      ((weights.getComponentType() === 5126 && !weights.getNormalized()) ||
      ([5121, 5123].includes(weights.getComponentType()) && weights.getNormalized())), '蒙皮权重通道格式或长度无效。');
    attributes.push({ indices, weights });
  }
  const idx = [], w = [];
  for (let vertex = 0; vertex < count; vertex++) {
    let sum = 0;
    for (const { indices, weights } of attributes) {
      indices.getElement(vertex, idx);
      weights.getElement(vertex, w);
      for (let slot = 0; slot < 4; slot++) {
        requireValid(joints[idx[slot]] && Number.isFinite(w[slot]) && w[slot] >= 0 && w[slot] <= 1,
          '顶点引用了不存在的关节或无效权重。');
        if (w[slot] > 0) usedJoints.add(joints[idx[slot]]);
        sum += w[slot];
      }
    }
    requireValid(Math.abs(sum - 1) < 0.002, '存在无权重或权重总和未归一化的顶点。');
  }
  return count;
}

function skeletalClips(root, joints) {
  const clips = [];
  for (const [index, animation] of root.listAnimations().entries()) {
    let duration = 0;
    for (const channel of animation.listChannels()) {
      if (!joints.has(channel.getTargetNode()) || !['rotation', 'translation', 'scale'].includes(channel.getTargetPath())) continue;
      const sampler = channel.getSampler(), times = sampler?.getInput(), values = sampler?.getOutput();
      const rotation = channel.getTargetPath() === 'rotation';
      if (times?.getType() !== 'SCALAR' || times.getComponentType() !== 5126 || times.getCount() < 2 ||
        values?.getType() !== (rotation ? 'VEC4' : 'VEC3') || values.getComponentType() !== 5126 ||
        values.getCount() !== times.getCount() * (sampler.getInterpolation() === 'CUBICSPLINE' ? 3 : 1)) continue;
      const t = times.getArray();
      if (t[0] >= 0 && t.every((v, i) => Number.isFinite(v) && (!i || v > t[i - 1])) &&
        values.getArray().every(Number.isFinite)) duration = Math.max(duration, t[t.length - 1]);
    }
    if (duration > 0) clips.push({ index, name: animation.getName() || '动作 ' + (index + 1), duration });
  }
  return clips;
}

export async function inspectCharacterRig(bytes) {
  const result = { status: 'invalid', reason: '', skins: 0, joints: 0, usedJoints: 0, weightedVertices: 0,
    skinnedMeshes: 0, unskinnedMeshes: 0, humanoid: 'unconfirmed', clips: [] };
  try {
    const { doc, scene } = await readModel(bytes);
    checkReferences(bytes);
    const nodes = new Set();
    scene.traverse(node => nodes.add(node));
    const skins = new Map(), pairs = new Map(), unique = new Set(), used = new Set();
    let checkedComponents = 0;
    for (const node of nodes) {
      const mesh = node.getMesh();
      const skin = node.getSkin();
      requireValid(!skin || mesh, '蒙皮节点没有对应的网格。');
      if (!mesh) continue;
      if (!skin) { result.unskinnedMeshes++; continue; }
      result.skinnedMeshes++;
      if (!skins.has(skin)) skins.set(skin, checkSkin(skin, nodes));
      const joints = skins.get(skin);
      for (const joint of joints) unique.add(joint);
      if (!pairs.has(mesh)) pairs.set(mesh, new Set());
      if (pairs.get(mesh).has(skin)) continue;
      pairs.get(mesh).add(skin);
      for (const primitive of mesh.listPrimitives()) {
        const count = primitive.getAttribute('POSITION')?.getCount() || 0;
        checkedComponents += count * primitive.listSemantics().length;
        if (checkedComponents > 24 * 1024 * 1024) throw new Error('暂不支持此规模的蒙皮网格。');
        result.weightedVertices += inspectWeights(primitive, joints, used);
      }
    }
    result.skins = skins.size;
    result.joints = unique.size;
    result.usedJoints = used.size;
    if (!result.weightedVertices) {
      result.status = 'unbound';
      result.reason = '主场景没有绑定到可渲染网格的骨骼蒙皮。';
      return result;
    }
    result.clips = skeletalClips(doc.getRoot(), unique);
    result.status = 'bound';
    result.reason = '已找到关节和有效的顶点权重，具体动作与人形适配程度请在预览中确认。';
  } catch (error) {
    result.status = error.message.includes('不支持') ? 'unsupported' : 'invalid';
    result.reason = error.message;
  }
  return result;
}

export async function verifyCharacterRigWithBlender(bytes, { executable } = {}) {
  const inspection = await inspectCharacterRig(bytes);
  if (inspection.status !== 'bound') return { status: 'inconclusive', reason: inspection.reason };
  if (activeBlenderProbes >= 2) throw problem(429, 'Blender 正在检查其他角色，请稍后重试。');
  activeBlenderProbes++;
  try { return await runBlenderProbe(bytes, executable); }
  finally { activeBlenderProbes--; }
}

async function runBlenderProbe(bytes, executable) {
  const paths = executable ? [executable] : process.platform === 'darwin'
    ? ['/Applications/Blender.app/Contents/MacOS/Blender', 'blender'] : ['blender'];
  const directory = await mkdtemp(join(tmpdir(), 'studio-character-rig-'));
  try {
    const input = join(directory, 'model.glb'), output = join(directory, 'probe.json');
    await writeFile(input, bytes);
    const env = { HOME: directory, USERPROFILE: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory };
    for (const key of ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'WINDIR']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    for (const binary of paths) {
      try {
        await run(binary, ['--background', '--factory-startup', '--disable-autoexec', '--python-exit-code', '1',
          '--python', probeScript, '--', input, output], { cwd: directory, env, timeout: 60000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024, windowsHide: true });
        const report = JSON.parse(await readFile(output, 'utf8'));
        return { ...report, reason: report.status === 'verified' ? '已转动测试骨骼，观察到蒙皮顶点随之移动。' : '未观察到可测量的蒙皮顶点移动，请人工检查。' };
      } catch (error) {
        if (error.code === 'ENOENT' && error.syscall?.startsWith('spawn')) continue;
        return { status: 'failed', reason: error.killed ? 'Blender 检查超过运行限制。' : 'Blender 无法完成本次模型检查，请检查可执行文件、模型和 glTF 导入支持。' };
      }
    }
    return { status: 'unavailable', reason: '未找到可运行的 Blender。' };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
