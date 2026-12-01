import { problem } from './errors.mjs';

export const roles = {
  parse: 'main',
  match: 'main',
  layout: 'scene',
  feedback: 'scene',
  brief: 'art',
  concept: 'art',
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
export function sceneEditScope(objects, { mode, editableIds, lockedIds = [], allowCamera, allowLight, operations, feedback = '', manual = false }) {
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
  const locked = new Set(lockedIds);
  if (!manual) {
    for (const object of objects) if (object.locked || object.artistLocked) locked.add(object.id);
  }
  const ids = selected.filter((id) => !locked.has(id));
  const initialBuild = mode === 'build' && editableIds === undefined;
  const camera = initialBuild || allowCamera === true;
  const light = initialBuild || allowLight === true;
  if (mode === 'feedback' && !ids.length && !camera && !light) {
    throw problem(400, '请指定可调整的实例或授权镜头、灯光。');
  }
  if (operations !== undefined && (!operations || typeof operations !== 'object' || Array.isArray(operations) ||
      Object.keys(operations).some(id => !selected.includes(id)))) {
    throw problem(400, '操作权限必须按已选实例填写。');
  }
  const move = /挪|移动|平移|左移|右移|上移|下移|摆|放|贴|靠近|move|place/i;
  const rotate = /旋转|转向|转动|朝向|面向|朝着|转身|调头|rotate|face toward/i;
  const negative = /不要|不得|不能|别|禁止|不可|不许|保持不动|do not|don't|never/i;
  const clauses = String(feedback).split(/[，,。；;！!、]|(?=不要|不得|不能|禁止|别|不可|不许)/)
    .map(c => c.trim()).filter(Boolean);
  const permitted = verb => clauses.some(c => !negative.test(c) && verb.test(c));
  const prohibited = verb => clauses.some(c => negative.test(c) && verb.test(c));
  const requestedMove = permitted(move), requestedRotation = permitted(rotate);
  const denyMove = prohibited(move), denyRotation = prohibited(rotate);
  if (mode === 'feedback' && !operations && ids.length > 1 && requestedRotation && requestedMove)
    throw problem(400, '多个物体有不同操作时，请按实例填写 operations。');
  if (mode === 'feedback' && !operations && ((requestedMove && denyMove) || (requestedRotation && denyRotation)))
    throw problem(400, '允许和禁止的动作冲突，请明确要修改的实例与操作。');
  let defaults = ['move', 'rotate'];
  if (mode === 'feedback') {
    defaults = [];
    if (!denyMove && (requestedMove || !requestedRotation)) defaults.push('move');
    if (!denyRotation && requestedRotation) defaults.push('rotate');
  }
  const byObject = Object.fromEntries(ids.map(id => {
    const allowed = operations === undefined ? defaults : operations[id];
    if (!Array.isArray(allowed) || allowed.length > 2 ||
        new Set(allowed).size !== allowed.length || allowed.some(op => !['move', 'rotate'].includes(op))) {
      throw problem(400, '实例操作仅支持移动和旋转。');
    }
    return [id, [...allowed]];
  }));
  return { ids, operations: byObject, camera, light };
}
