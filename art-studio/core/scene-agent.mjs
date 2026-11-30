import { createHash } from 'node:crypto';
import { connectEngine } from './engine-bridge.mjs';
import { requestSceneTool } from './gateway.mjs';
import { problem, imageUpload } from './db.mjs';
import { sceneItemsFor } from './spec.mjs';
import { eulerRotation } from '../scene/native.mjs';
import { layoutConflicts } from '../scene/tools.mjs';

const READ = 'art_read_scene',
  EDIT = 'art_edit_scene',
  CAPTURE = 'art_capture_camera';
const finite = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
const vector = (v, lo, hi, length = 3) =>
  Array.isArray(v) && v.length === length && v.every((x) => finite(x, lo, hi));
const record = (v) => v && typeof v === 'object' && !Array.isArray(v);
const keys = (v, allowed) => record(v) && Object.keys(v).every((k) => allowed.includes(k));
const vecSchema = { type: 'array', minItems: 3, maxItems: 3, items: { type: 'number' } };
const editTool = {
  name: EDIT,
  description: '对允许的目标实例提交一批局部变换，或调整本次授权的目标镜头和主光。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      changes: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: {
            id: { type: 'string' },
            x: { type: 'number' },
            y: { type: 'number', description: '插槽高度；按需求放置到另一物体上时使用。' },
            z: { type: 'number' },
            rotation: { type: 'number' },
          },
        },
      },
      camera: {
        type: 'object',
        additionalProperties: false,
        properties: { position: vecSchema, target: vecSchema, fov: { type: 'number' } },
      },
      light: {
        type: 'object',
        additionalProperties: false,
        properties: { euler: vecSchema, color: vecSchema, illuminance: { type: 'number' } },
      },
    },
  },
};

function validCamera(c) {
  return (
    record(c) &&
    vector(c.position, -10000, 10000) &&
    vector(c.target, -10000, 10000) &&
    finite(c.fov, 1, 179) &&
    Math.hypot(...c.position.map((x, i) => x - c.target[i])) > 0.001
  );
}
function validLight(l) {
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

function snapshot(value, project) {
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

function checkPatch(before, patch, permissions, spec) {
  const reject = (msg) => {
    throw problem(422, msg, 'SCENE_EDIT_REJECTED');
  };
  if (!keys(patch, ['changes', 'camera', 'light'])) reject('工具返回不支持的修改字段。');
  const after = structuredClone(before);
  const ids = new Map(after.objects.map((o) => [o.id, o]));
  const changes = patch.changes ?? [];
  if (!Array.isArray(changes) || changes.length > ids.size) reject('对象变更数量无效。');
  for (const change of changes) {
    if (
      !keys(change, ['id', 'x', 'y', 'z', 'rotation']) ||
      Object.keys(change).length < 2 ||
      !permissions.ids.includes(change.id) ||
      !ids.has(change.id)
    )
      reject('地编不能修改未授权、重复或锁定的物体。');
    const item = ids.get(change.id);
    ids.delete(change.id);
    for (const field of ['x', 'y', 'z', 'rotation'])
      if (Object.hasOwn(change, field)) {
        if (
          !finite(change[field], field === 'rotation' ? -3600 : -100, field === 'rotation' ? 3600 : 100)
        )
          reject('地编坐标或角度超出范围。');
        if (field === 'y') {
          item.engineTransform ??= { y: 0, euler: [0, item.rotation, 0], scale: [1, 1, 1] };
          item.engineTransform.y = change.y;
        } else item[field] = change[field];
        if (field === 'rotation' && item.engineTransform) item.engineTransform.euler[1] = change[field];
      }
  }
  if (patch.camera) {
    if (!permissions.camera || !keys(patch.camera, ['position', 'target', 'fov']))
      reject('镜头修改未获授权。');
    after.camera = { ...after.camera, ...patch.camera };
    if (!validCamera(after.camera)) reject('镜头方位或视场角无效。');
  }
  if (patch.light) {
    if (!permissions.light || !keys(patch.light, ['euler', 'color', 'illuminance']))
      reject('灯光修改未获授权。');
    after.light = { ...after.light, ...patch.light };
    if (!validLight(after.light)) reject('灯光变换无效。');
  }
  const issues = layoutConflicts(after, spec);
  if (issues.length) reject(issues.join(' '));
  return after;
}

function verifyApplied(scene, expected) {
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
    if (
      actual.modelUrl !== item.modelUrl ||
      actual.assetVersion !== item.assetVersion ||
      !close(actual.x, item.x) ||
      !close(actual.z, item.z) ||
      !close(observed.y, wanted.y) ||
      !equalVector(observed.scale, wanted.scale) ||
      !equalRotation(observed.euler, wanted.euler) ||
      !item.anchors.every((a) =>
        equalVector(actual.anchors.find((n) => n.id === a.id).position, a.position),
      )
    )
      throw problem(409, '现场实例与提交的局部修改不一致。');
  }
}
function selectTargets(allIds, editableIds, lockedIds, mode) {
  const check = (v) =>
    Array.isArray(v) &&
    v.length <= allIds.length &&
    new Set(v).size === v.length &&
    v.every((id) => allIds.includes(id));
  if (!check(lockedIds) || (editableIds !== undefined && !check(editableIds)))
    throw problem(400, '可编辑或锁定对象 ID 无效。');
  return (editableIds ?? (mode === 'build' ? allIds : [])).filter((id) => !lockedIds.includes(id));
}
async function screenshot(call, project, state) {
  const frame = await call(CAPTURE, {
    projectId: project.id,
    expectedEngineVersion: state.engineVersion,
    scenePath: state.scenePath,
  });
  if (
    frame.projectId !== project.id ||
    frame.engineVersion !== state.engineVersion ||
    frame.scenePath !== state.scenePath
  )
    throw problem(409, '目标镜头截图与读取的引擎版本不一致。');
  return imageUpload(frame.image);
}
async function beforeMutation(fn) {
  if (fn && (await fn()) === false) throw problem(409, '工作台场景在编辑过程中已变化。');
}

export async function verifyEngineRevision({ environment, project, engineVersion }) {
  const call = await connectEngine(environment, [READ]);
  const live = snapshot(await call(READ, { projectId: project.id }), project);
  if (
    !live.scene ||
    live.saved === false ||
    live.engineVersion !== engineVersion ||
    (project.engineReceipt?.scenePath && live.scenePath !== project.engineReceipt.scenePath)
  )
    throw problem(409, '编辑器现场已更改，请重新读取目标镜头再验收。');
  return live.engineVersion;
}

export async function runSceneAgent({
  environment,
  project,
  repo,
  mode,
  feedback = '',
  editableIds,
  lockedIds = [],
  allowCamera = false,
  allowLight = false,
  requestId,
  assertCurrent,
}) {
  if (!['build', 'feedback', 'adopt'].includes(mode) || !project.scene)
    throw problem(400, '地编模式或场景无效。');
  if (mode === 'feedback' && (typeof feedback !== 'string' || !feedback.trim() || feedback.length > 3000))
    throw problem(400, '请填写美术反馈（1–3000 字）。');
  if (
    mode !== 'adopt' &&
    (!environment.STUDIO_MODEL_URL ||
      !environment.STUDIO_MODEL_KEY ||
      !(environment.STUDIO_SCENE_MODEL || environment.STUDIO_MODEL))
  )
    throw problem(409, '地编 Agent 需要配置公司模型网关与地编模型。');
  const allIds = project.scene.objects.map((o) => o.id);
  const ids = selectTargets(allIds, editableIds, lockedIds, mode);
  const permissions = {
    ids,
    camera: mode === 'build' || allowCamera === true,
    light: mode === 'build' || allowLight === true,
  };
  if (mode === 'feedback' && !ids.length && !permissions.camera && !permissions.light)
    throw problem(400, '请指定可调整的实例或授权镜头、灯光。');
  const requestKey = createHash('sha256')
    .update(
      JSON.stringify([
        project.id,
        project.scene.version,
        mode,
        feedback,
        ids,
        lockedIds,
        permissions,
        requestId ?? null,
      ]),
    )
    .digest('hex');
  const call = await connectEngine(
    environment,
    mode === 'adopt' ? [READ, CAPTURE] : [READ, EDIT, CAPTURE],
  );
  const read = async () => snapshot(await call(READ, { projectId: project.id }), project);
  let live = await read();
  if (live.saved === false) throw problem(409, '当前编辑器有未保存的修改，请先在引擎中保存。');
  if (project.engineReceipt?.scenePath && live.scenePath !== project.engineReceipt.scenePath)
    throw problem(409, '当前打开的引擎场景与该项目上次保存的位置不符。');
  if (!live.scene && (mode !== 'build' || project.engineReceipt))
    throw problem(409, '当前场景中没有已绑定的项目实例。');
  if (live.scene && mode !== 'build') {
    for (const item of live.scene.objects) {
      const expected = project.scene.objects.find((o) => o.id === item.id);
      if (item.modelUrl !== expected.modelUrl || item.assetVersion !== expected.assetVersion)
        throw problem(409, '引擎中的模型绑定与工作台不一致，请同步已核准的模型后重试。');
    }
  }
  const localVersion = project.scene.version + 1;
  if (mode !== 'adopt' && live.lastRequestId !== requestKey) {
    const current = live.scene || project.scene;
    let patch = { changes: [] };
    const shouldPlan = mode === 'feedback' || !live.scene;
    if (shouldPlan) {
      const frame = live.scene ? await screenshot(call, project, live) : null;
      const payload = {
        mode,
        feedback,
        scene: current,
        sceneNotes: project.spec.sceneNotes,
        sceneItems: sceneItemsFor(project.spec),
        overlapPairs: project.spec.overlapPairs || [],
        editableIds: ids,
        lockedIds,
        allowCamera: permissions.camera,
        allowLight: permissions.light,
      };
      const messages = [
        {
          role: 'system',
          content:
            '你是地编 Agent。调用 art_edit_scene，使用引擎现场坐标在允许范围内调整对象、镜头、灯光。保留未提及实例与人工编辑。初次建场按需求布局，避开重叠的大件并保留通道。给绝对坐标与角度，不能重建整场。',
        },
        {
          role: 'user',
          content: frame
            ? [
                { type: 'text', text: JSON.stringify(payload) },
                {
                  type: 'image_url',
                  image_url: { url: 'data:' + frame.mime + ';base64,' + frame.bytes.toString('base64') },
                },
              ]
            : JSON.stringify(payload),
        },
      ];
      for (let attempt = 0; attempt < 2; attempt++) {
        patch = await requestSceneTool(environment, messages, editTool);
        try {
          checkPatch(current, patch, permissions, project.spec);
          break;
        } catch (error) {
          if (error.code !== 'SCENE_EDIT_REJECTED' || attempt) throw error;
          messages.push({ role: 'user', content: '工具预检尚未写入编辑器。请修正：' + error.message });
        }
      }
    }
    const localById = new Map(project.scene.objects.map((o) => [o.id, o]));
    const appearances = (live.scene?.objects || [])
      .filter((o) => {
        const dest = localById.get(o.id);
        return dest.modelUrl !== o.modelUrl || dest.assetVersion !== o.assetVersion;
      })
      .map((o) => {
        const d = localById.get(o.id);
        return { id: o.id, modelUrl: d.modelUrl, assetVersion: d.assetVersion };
      });
    const expected = checkPatch(current, patch, permissions, project.spec);
    for (const a of appearances)
      Object.assign(
        expected.objects.find((o) => o.id === a.id),
        a,
      );
    const allowedFiles = live.scene ? appearances : project.scene.objects,
      models = {};
    for (const o of allowedFiles)
      if (o.modelUrl && !models[o.modelUrl])
        models[o.modelUrl] = repo.file(o.modelUrl).bytes.toString('base64');
    await beforeMutation(assertCurrent);
    repo.change(project.id, (p) => {
      p.pendingSceneEdit = { requestKey, expected };
    });
    const reply = await call(EDIT, {
      projectId: project.id,
      scenePath: live.scenePath,
      expectedEngineVersion: live.engineVersion,
      requestId: requestKey,
      initialize: live.scene ? null : project.scene,
      patch,
      appearances,
      models,
    });
    live = await read();
    if (
      !live.scene ||
      live.saved === false ||
      live.engineVersion !== reply.engineVersion ||
      live.lastRequestId !== requestKey ||
      live.scenePath !== reply.scenePath ||
      reply.projectId !== project.id
    )
      throw problem(409, '引擎写入后现场版本已经变化，请重新读取。');
  }
  if (mode !== 'adopt') {
    const intent = repo.get(project.id).pendingSceneEdit;
    if (intent?.requestKey !== requestKey) throw problem(409, '缺少本次修改的记录，请重新读取现场。');
    verifyApplied(live.scene, intent.expected);
  }
  const image = await screenshot(call, project, live);
  await beforeMutation(assertCurrent);
  const scene = { ...live.scene, version: localVersion };
  return {
    scene,
    receipt: { sceneVersion: localVersion, engineVersion: live.engineVersion, scenePath: live.scenePath },
    witness: {
      version: localVersion,
      url: repo.saveFile(image.bytes, image.mime),
      source: 'engine',
      engineVersion: live.engineVersion,
    },
  };
}
