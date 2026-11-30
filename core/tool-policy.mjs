import { problem } from './errors.mjs';

export const roles = {
  parse: 'main',
  match: 'main',
  layout: 'scene',
  feedback: 'scene',
  brief: 'art',
  concept: 'art',
  segment: 'art',
  model: 'art',
  import: 'art',
  review: 'art',
  place: 'scene',
  check: 'scene',
};

export const PROVIDER_LIMIT = 3;

export function assertTaskAllowed(project, task) {
  if (!Object.hasOwn(roles, task.op) || roles[task.op] !== task.role) {
    throw problem(403, '当前角色无权执行该工具。');
  }
  if (
    task.role === 'art' &&
    ['brief', 'concept'].includes(task.op) &&
    (!project.styleVersion || !project.references.length)
  )
    throw problem(409, '缺少风格版本或项目参考图。');
}

// The same scope constrains the model's tool call, the engine write, and its idempotency key.
export function sceneEditScope(objects, { mode, editableIds, lockedIds = [], allowCamera, allowLight }) {
  const allIds = objects.map((object) => object.id);
  const validSelection = (ids) =>
    Array.isArray(ids) &&
    ids.length <= allIds.length &&
    new Set(ids).size === ids.length &&
    ids.every((id) => allIds.includes(id));
  if (!validSelection(lockedIds) || (editableIds !== undefined && !validSelection(editableIds))) {
    throw problem(400, '可编辑或锁定对象 ID 无效。');
  }
  const selected = editableIds ?? (mode === 'build' ? allIds : []);
  const ids = selected.filter((id) => !lockedIds.includes(id));
  const camera = mode === 'build' || allowCamera === true;
  const light = mode === 'build' || allowLight === true;
  if (mode === 'feedback' && !ids.length && !camera && !light) {
    throw problem(400, '请指定可调整的实例或授权镜头、灯光。');
  }
  return { ids, camera, light };
}
