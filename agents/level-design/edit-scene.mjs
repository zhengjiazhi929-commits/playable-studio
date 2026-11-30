import { createHash } from 'node:crypto';
import { connectEngine } from '../../capabilities/mcp/client/engine-bridge.mjs';
import { engineEnvironment } from '../../capabilities/mcp/client/project-engine.mjs';
import { requestSceneTool } from '../../capabilities/models/gateway.mjs';
import { problem } from '../../core/errors.mjs';
import { sceneEditScope } from '../../core/tool-policy.mjs';
import { imageUpload } from '../../storage/files.mjs';
import { sceneItemsFor } from '../planning/parse-spec.mjs';
import { snapshot, validCamera, validLight, verifyApplied } from '../../capabilities/mcp/client/scene-state.mjs';
import { layoutConflicts } from '../../capabilities/tools/scene/tools.mjs';
import { observeSceneWork } from './progress.mjs';

const READ = 'art_read_scene',
  EDIT = 'art_edit_scene',
  CAPTURE = 'art_capture_camera';
const finite = (v, lo, hi) => Number.isFinite(v) && v >= lo && v <= hi;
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

export function checkPatch(before, patch, permissions, spec) {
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
        if (!finite(change[field], field === 'rotation' ? -3600 : -100, field === 'rotation' ? 3600 : 100))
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
  const call = await connectEngine(engineEnvironment(environment, project), [READ]);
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

export function runSceneAgent(options) {
  return observeSceneWork(options.onProgress, report => editScene(options, report));
}

async function editScene({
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
  taskKey,
  assertCurrent,
  acceptPreviousBinding,
}, report) {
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
  const permissions = sceneEditScope(project.scene.objects, {
    mode,
    editableIds,
    lockedIds,
    allowCamera,
    allowLight,
  });
  const { ids } = permissions;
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
  const engine = project.engine === 'unity' ? 'Unity' : 'Cocos';
  report('connecting', '正在连接 ' + engine + ' 并检查地编工具。');
  const call = await connectEngine(engineEnvironment(environment, project), mode === 'adopt' ? [READ, CAPTURE] : [READ, EDIT, CAPTURE]);
  const read = async () => snapshot(await call(READ, { projectId: project.id }), project);
  report('connected', '已连接 ' + engine + '，正在读取编辑器中的场景。');
  let live = await read();
  const revision = () => ({ scenePath: live.scenePath, engineVersion: live.engineVersion });
  if (live.saved === false) throw problem(409, '当前编辑器有未保存的修改，请先在引擎中保存。');
  if (project.engineReceipt?.scenePath && live.scenePath !== project.engineReceipt.scenePath)
    throw problem(409, '当前打开的引擎场景与该项目上次保存的位置不符。');
  if (!live.scene && (mode !== 'build' || project.engineReceipt))
    throw problem(409, '当前场景中没有已绑定的项目实例。', 'SCENE_NOT_INITIALIZED');
  if (live.scene && mode !== 'build') {
    for (const item of live.scene.objects) {
      const expected = project.scene.objects.find((o) => o.id === item.id);
      if ((item.modelUrl !== expected.modelUrl || item.assetVersion !== expected.assetVersion) &&
          !(mode === 'adopt' && acceptPreviousBinding?.(item, expected)))
        throw problem(409, '引擎中的模型绑定与工作台不一致，请同步已核准的模型后重试。', 'SCENE_BINDING_MISMATCH');
    }
  }
  const localVersion = project.scene.version + 1;
  if (mode !== 'adopt' && live.lastRequestId !== requestKey) {
    const current = live.scene || project.scene;
    let patch = { changes: [] };
    const shouldPlan = mode === 'feedback' || !live.scene;
    if (shouldPlan) {
      if (live.scene) report('reading-camera', '正在截取调整前的目标镜头，供地编查看。', revision());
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
        report('planning', attempt ? '地编正在根据坐标检查结果修正方案。' :
          mode === 'feedback' ? '地编正在结合现场截图和反馈安排修改。' : '地编正在规划灰盒物件的位置和镜头。', revision());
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
      p.pendingSceneEdit = { requestKey, expected, ...(taskKey && { taskKey }) };
    });
    if (!live.scene) report('applying-layout', '正在 ' + engine + ' 中摆放灰盒物件并设置镜头。', revision());
    else if (appearances.length) report('applying-model', '正在 ' + engine + ' 中绑定已确认的模型。', revision());
    else report('applying-edit', '正在向 ' + engine + ' 提交场景修改并保存。', revision());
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
    report('verifying', '引擎已响应保存请求，正在读回场景核对版本和物件。', { scenePath: live.scenePath });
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
  } else if (mode !== 'adopt') {
    report('verifying', '已读到上次提交的修改，正在核对现场。', revision());
  }
  if (mode !== 'adopt') {
    const intent = repo.get(project.id).pendingSceneEdit;
    if (intent?.requestKey !== requestKey) throw problem(409, '缺少本次修改的记录，请重新读取现场。');
    verifyApplied(live.scene, intent.expected);
  }
  report('capturing', '正在截取并核对 ' + engine + ' 当前版本的目标镜头。', revision());
  const image = await screenshot(call, project, live);
  await beforeMutation(assertCurrent);
  const scene = { ...live.scene, version: localVersion };
  return {
    scene,
    lastRequestId: live.lastRequestId,
    receipt: { sceneVersion: localVersion, engineVersion: live.engineVersion, scenePath: live.scenePath },
    witness: {
      version: localVersion,
      url: repo.saveFile(image.bytes, image.mime),
      source: 'engine',
      engineVersion: live.engineVersion,
    },
  };
}
