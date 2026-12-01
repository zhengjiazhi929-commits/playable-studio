import { problem } from '../core/errors.mjs';
import { log, now } from '../core/events.mjs';
import { imageUpload } from '../storage/files.mjs';
import { requireRig } from './character-rig.mjs';
import { needsReuseDecision } from './model-review.mjs';
import { checkScene } from '../capabilities/tools/scene/spatial.mjs';

export function auditScene(project, repo) {
  const scene = project.scene;
  if (!scene || !Array.isArray(scene.objects)) throw problem(422, '场景还没有可核对的实例。');
  const slots = new Map();
  const cards = new Map(repo.cards().map((card) => [card.id + '@' + card.version, card]));
  for (const asset of project.spec.assets) {
    if (asset.modelCandidate && !['approved', 'adopted'].includes(asset.modelCandidate.status)) {
      throw problem(422, asset.name + ' 的候选模型尚未获美术确认。');
    }
    const selected = asset.output || (asset.match?.status === 'reuse' ? asset.match : null);
    if (!selected?.url) throw problem(422, asset.name + ' 尚无可用的正式模型。');
    const version = selected.id + '@' + selected.version;
    const card = cards.get(version);
    if (!card || card.url !== selected.url) throw problem(422, asset.name + ' 的选用版本与资产目录不一致。');
    if (needsReuseDecision(project, asset, card, repo))
      throw problem(422, asset.name + ' 在旧流程中被自动复用，其外观尚未获美术确认。');
    requireRig(project, asset, card.url);
    if (repo.file(card.url).mime !== 'model/gltf-binary')
      throw problem(422, asset.name + ' 的正式资产文件类型错误。');
    for (let i = 1; i <= asset.instances; i++) {
      slots.set(asset.id + '--' + i, { asset, version, url: card.url });
    }
  }
  for (const object of scene.objects) {
    const slot = slots.get(object.id);
    if (!slot || slot.asset.id !== object.assetKey || object.kind !== (slot.asset.kind || 'prop'))
      throw problem(422, '出现未计划、重复或类型错误的实例：' + object.id);
    if (object.assetVersion !== slot.version || object.modelUrl !== slot.url) {
      throw problem(422, object.id + ' 没有使用选定的模型版本和文件。');
    }
    slots.delete(object.id);
  }
  if (slots.size) throw problem(422, '场景缺少已计划实例：' + [...slots.keys()].join('、'));
  return {
    sceneVersion: scene.version,
    objects: scene.objects.map(({ id, kind, assetKey, assetVersion, modelUrl, x, z, rotation }) => ({
      id,
      kind,
      assetKey,
      assetVersion,
      modelUrl,
      x,
      z,
      rotation,
    })),
    checks: ['逐实例 ID 与种类', '每类数量', '选中版本与文件', '正式模型可读取'],
  };
}

export function stageWitness(project, repo, input) {
  if (!['review', 'complete'].includes(project.status) || input.version !== project.scene?.version)
    throw problem(409, '只可为当前待验收版本保存截图。');
  const file = imageUpload(input.image);
  const source = input.source === 'upload' ? 'upload' : 'webgl';
  const existing = project.witness;
  if (
    existing?.version === input.version &&
    existing.source === source &&
    repo.file(existing.url).bytes.equals(file.bytes)
  )
    return;
  if (project.status === 'complete' || repo.approval(project.id, input.version))
    throw problem(409, '该版本的验收记录已固定，请在新版本中提交修改。');
  if (existing?.version === input.version && input.expectedWitnessUrl !== existing.url)
    throw problem(409, '该版本已有预览截图，请核对后携带 expectedWitnessUrl 再更换。');
  project.witness = {
    version: input.version,
    url: repo.saveFile(file.bytes, file.mime),
    source,
    ...(existing?.version === input.version ? { replaced: true } : {}),
  };
  log(project, 'preview', '已记录场景 v' + input.version + ' 的验收截图。');
}

export function sealApproval(project, repo, input, { engineRequired = false } = {}) {
  const { version, witnessUrl } = input;
  if (!['review', 'complete'].includes(project.status) || !project.scene || version !== project.scene.version)
    throw problem(409, '请验收当前已核对的场景版本。');
  if (project.sceneInspection?.sceneVersion === version && !project.sceneInspection.ok)
    throw problem(422, '该版本仍有未解决的场景检查问题。');
  const prior = repo.approval(project.id, version);
  if (prior) {
    if (witnessUrl && prior.witness.url !== witnessUrl) throw problem(409, '此版本已有不同的验收截图。');
    return prior;
  }
  const check = project.sceneInspection;
  if ((!check || check.stage !== 'final' || check.sceneVersion !== version || check.specRevision !== project.spec.revision)
      && !checkScene(project.scene,project.spec).ok)
    throw problem(422, '当前场景仍有未解决的空间问题，请先在地编工作台处理。');
  const w = project.witness;
  if (!w || w.version !== version) throw problem(422, '请先保存该版本的预览截图。');
  if ((witnessUrl && w.url !== witnessUrl) || (w.replaced && !witnessUrl))
    throw problem(409, '预览截图已变更，请按实际查看的截图确认。');
  if (
    engineRequired &&
    (w.source !== 'engine' ||
      !w.engineVersion ||
      w.engineVersion !== project.engineReceipt?.engineVersion ||
      project.engineReceipt?.sceneVersion !== version)
  )
    throw problem(409, '请先从当前引擎版本取回目标镜头。');
  auditScene(project, repo);
  repo.file(w.url);
  const sceneUrl = repo.saveFile(Buffer.from(repo.geometry.stringify(project.scene)), 'application/json');
  const receipt = {
    projectId: project.id,
    sceneVersion: version,
    sceneUrl,
    witness: { ...w },
    approvedAt: now(),
    ...(w.source === 'engine'
      ? { engineVersion: w.engineVersion, scenePath: project.engineReceipt.scenePath }
      : {}),
  };
  repo.putApproval(receipt);
  project.reviewedVersion = version;
  project.status = 'complete';
  log(project, 'review', '美术已确认场景 v' + version + '，截图和场景快照已归档。');
  return receipt;
}
