import { createHash } from 'node:crypto';
import { validateModel } from '../capabilities/tools/model-production/tools.mjs';
import { problem } from '../core/errors.mjs';
import { log, now } from '../core/events.mjs';

const maxStageBytes = 8 * 1024 * 1024;
const digest = value => createHash('sha256').update(value).digest('hex');

function readCamera(input) {
  const vector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
  const { position, target, fov } = input ?? {};
  if (!vector(position) || !vector(target) || position.every((coord, i) => coord === target[i]) ||
      !Number.isFinite(fov) || fov <= 0 || fov >= 180)
    throw problem(422, '请提供有效的场景镜头位置、目标点与视角。');
  return { position, target, fov };
}

function readStage(stage) {
  const id = stage?.id;
  const label = typeof stage?.label === 'string' ? stage.label.trim() : '';
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id) ||
      !label || label.length > 80 || /\p{Cc}/u.test(label))
    throw problem(422, '场景阶段需要独立标识与 1–80 字的名称。');
  const encoded = stage.file?.dataUrl;
  if (typeof encoded !== 'string') throw problem(422, '请为「' + label + '」选择 GLB 文件。');
  const match = /^data:[^;,]*;base64,([A-Za-z0-9+/]+={0,2})$/.exec(encoded);
  if (!match) throw problem(422, '「' + label + '」的 GLB 文件编码不正确。');
  if (Buffer.byteLength(match[1], 'base64') > maxStageBytes) throw problem(413, '单个草稿场景最大为 8 MB。');
  const bytes = Buffer.from(match[1], 'base64');
  const checked = validateModel(bytes, { parts: [] });
  if (!checked.ok) throw problem(422, '「' + label + '」模型校验失败：' + checked.issues.join('；'));
  return { id, label, bytes };
}

export function saveSceneDraft(repo, projectId, input) {
  const baseVersion = input.baseVersion;
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 0 || baseVersion === Number.MAX_SAFE_INTEGER)
    throw problem(400, '请指定当前场景草稿版本。');
  if (!Array.isArray(input.stages) || !input.stages.length || input.stages.length > 8)
    throw problem(422, '每份草稿需有 1–8 个可预览的场景阶段。');
  const camera = readCamera(input.camera);
  const stages = input.stages.map(readStage);
  if (new Set(stages.map(stage => stage.id)).size !== stages.length)
    throw problem(422, '每个场景阶段的标识应互不相同。');
  const signature = digest(JSON.stringify([camera, stages.map(({ id, label, bytes }) => [id, label, digest(bytes)])]));
  const version = baseVersion + 1;
  return repo.change(projectId, project => {
    (project.sceneDrafts ??= []).push({
      version, createdAt: now(), signature, camera,
      stages: stages.map(({ id, label, bytes }) => ({ id, label, url: repo.saveFile(bytes, 'model/gltf-binary') })),
    });
    log(project, 'scene', '已保存地编草稿 v' + version + '（' + stages.map(stage => stage.label).join('、') + '）。',
      undefined, { step: 'scene-draft', version });
  }, project => {
    if (project.status !== 'draft' || !project.plannedAt || project.scene)
      throw problem(409, '请在完成规格且尚未启动正式制作的项目中提交地编草稿。');
    const previous = project.sceneDrafts?.at(-1);
    if (previous?.version === version && previous.signature === signature) return false;
    if ((previous?.version ?? 0) !== baseVersion)
      throw problem(409, '场景草稿版本已更新，请刷新后再提交。');
    return true;
  }) ?? repo.get(projectId);
}
