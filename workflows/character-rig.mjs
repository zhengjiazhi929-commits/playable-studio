import { createHash } from 'node:crypto';
import { inspectCharacterRig, verifyCharacterRigWithBlender } from '../capabilities/tools/model-production/character-rig.mjs';
import { validateModel } from '../capabilities/tools/model-production/tools.mjs';
import { problem } from '../core/errors.mjs';
import { log, now } from '../core/events.mjs';
import { addArtifact, done, getTask, hasSceneClaim, recompute, task } from '../core/task-state.mjs';
import { characterRigView, productionModel, requireRig, rigInputKey, rigRecord, saveRigReport } from '../review/character-rig.mjs';
import { recordDecision } from '../review/model-review.mjs';
import { expand } from './production.mjs';

export { characterRigView };

function guard(project, key, request) {
  const view = characterRigView(project, key);
  if (!Number.isSafeInteger(request.expectedRevision) || request.expectedRevision < 0 ||
      (request.baseUrl !== null && typeof request.baseUrl !== 'string'))
    throw problem(400, '请提交当前角色版本和模型地址。');
  if (view.revision !== request.expectedRevision || (view.source?.url ?? null) !== request.baseUrl)
    throw problem(409, '角色模型版本已变化，请刷新后重试。');
  return view;
}

function uploadBytes(file) {
  const name = typeof file?.name === 'string' ? file.name.trim() : '';
  if (!name || name.length > 180 || !/\.glb$/i.test(name) || /[/\\\p{Cc}]/u.test(name))
    throw problem(422, '请选择 GLB 模型文件。');
  const match = /^data:[^;,]*;base64,([A-Za-z\d+/]+={0,2})$/.exec(file?.dataUrl ?? '');
  if (!match) throw problem(422, '模型文件编码不正确。');
  const bytes = Buffer.from(match[1], 'base64');
  if (bytes.length > 32 * 1024 * 1024) throw problem(413, '单个 GLB 最大为 32 MB。');
  if (bytes.length < 20 || bytes.toString('ascii', 0, 4) !== 'glTF' ||
      bytes.readUInt32LE(4) !== 2 || bytes.readUInt32LE(8) !== bytes.length)
    throw problem(422, '需要完整的 GLB 2.0 文件。');
  return bytes;
}

function adoptUploaded(repo, project, asset, record, view) {
  if (project.status === 'draft' && !project.plannedAt)
    throw problem(409, '请先完成项目规格，避免规划覆盖角色的选择。');
  if (!view.canAdopt) throw problem(409, '只能采用通过绑定检查、待确认的上传版本。');
  requireRig(project, asset, view.source.url);
  if (project.pendingSceneEdit || hasSceneClaim(project) || project.tasks.some(t =>
    t.assetKey === asset.id && ['running', 'waiting'].includes(t.status)))
    throw problem(409, '该角色或场景正在处理，请先暂停或等本次操作完成再采用。');
  const bytes = repo.file(view.source.url).bytes;
  const validation = validateModel(bytes, asset);
  if (!validation.ok) throw problem(422, '模型结构仍需修复：' + validation.issues.join('；'));
  const upload = record.uploads.at(-1);
  const id = 'lib-rig-' + createHash('sha256').update(project.id + '/' + asset.id).digest('hex').slice(0, 24);
  const version = (repo.cards().find(card => card.id === id)?.version ?? 0) + 1;
  const card = repo.putCard({ id, version, name: asset.name, kind: asset.kind, parts: asset.parts,
    tags: [], source: 'upload', description: asset.description, styleVersion: project.styleVersion,
    url: upload.url, evidence: validation.evidence, approval: { projectId: project.id, assetKey: asset.id, reviewedAt: now() } });
  upload.adoptedAt = now();
  const output = { id, version, url: card.url };
  asset.output = output;
  asset.match = { ...output, status: 'reuse', name: card.name, manual: true };
  asset.productionRevision = (asset.productionRevision ?? 0) + 1;
  asset.productionPaused = false;
  const candidate = asset.modelCandidate;
  if (candidate) {
    const validationUrl = repo.saveFile(Buffer.from(JSON.stringify(validation)), 'application/json');
    recordDecision(asset, { ...candidate, url: card.url, validationUrl, version: candidate.version + 1 }, 'adopt',
      { previousModelUrl: candidate.url, output });
  }
  addArtifact(project, { key: 'model:' + asset.id, assetKey: asset.id }, 'model', card.url, asset.name + ' · 已采用绑定模型',
    { source: 'manual', productionRevision: asset.productionRevision, version, baseModelUrl: upload.parentUrl });
  if (project.status === 'draft') {
    project.spec.revision++;
    return;
  }
  for (const t of project.tasks.filter(t => t.assetKey === asset.id && (t.role === 'art' || t.op === 'match') && !done(t)))
    Object.assign(t, { status: 'skipped', finishedAt: now(), error: null });
  expand(project);
  for (const key of ['place:' + asset.id, 'check']) {
    const previous = getTask(project, key);
    Object.assign(previous, task(previous.op, previous.deps, key === 'check' ? null : asset), { attempt: previous.attempt });
  }
  project.witness = null;
  project.reviewedVersion = null;
  project.status = 'running';
  recompute(project);
}

export async function editCharacterRig(repo, projectId, assetKey, input, env = {}) {
  if (!['inspect', 'upload', 'blender', 'adopt'].includes(input.action)) throw problem(422, '未知角色操作。');
  const snapshot = repo.get(projectId);
  const previous = guard(snapshot, assetKey, input);
  const initialAsset = snapshot.spec.assets.find(asset => asset.id === assetKey);
  const initialKey = rigInputKey(snapshot, initialAsset);
  const { action } = input;
  if (action !== 'upload' && !previous.source) throw problem(409, '请先上传或生成角色 GLB。');
  const bytes = action === 'upload' ? uploadBytes(input.file) : action === 'adopt' ? null : repo.file(previous.source.url).bytes;
  const report = action === 'inspect' || action === 'upload' ? await inspectCharacterRig(bytes) : previous.report;
  if (action === 'upload' && report.status === 'invalid') throw problem(422, report.reason);
  let probe;
  if (action === 'blender') {
    if (report?.status !== 'bound') throw problem(409, '请先完成有效的结构绑定检查。');
    probe = await verifyCharacterRigWithBlender(bytes, { executable: env.BLENDER_EXECUTABLE });
  }
  const project = repo.change(projectId, p => {
    const view = guard(p, assetKey, input);
    const asset = p.spec.assets.find(row => row.id === assetKey);
    if (rigInputKey(p, asset) !== initialKey)
      throw problem(409, '检查期间角色的来源或规格已更新，请刷新。');
    const record = rigRecord(p, asset);
    let url = view.source?.url;
    if (action === 'upload') {
      url = repo.saveFile(bytes, 'model/gltf-binary');
      if (url === view.source?.url && record.reports[url]) return;
      if (url !== view.source?.url) {
        record.uploads.push({ url, version: record.uploads.length + 1, parentUrl: productionModel(p, asset)?.url ?? null,
          parentSource: productionModel(p, asset), parentKey: initialKey,
          label: input.file.name.trim(), createdAt: now() });
      }
    }
    if (action === 'adopt') adoptUploaded(repo, p, asset, record, view);
    else if (action === 'blender') record.reports[url] = { ...record.reports[url], blender: probe };
    else {
      const existing = record.reports[url];
      if (existing?.blender) report.blender = existing.blender;
      saveRigReport(p, asset, url, report);
    }
    record.revision++;
    const labels = { inspect: '已检查角色绑定', upload: '已上传待确认的角色模型', blender: '已记录 Blender 动作验证结果', adopt: '已由美术采用角色模型' };
    log(p, 'manual', asset.name + ' · ' + labels[action], 'model:' + asset.id, {
      step: 'character-rig', action, assetKey, modelUrl: url, rigRevision: record.revision,
      status: action === 'blender' ? probe.status : report?.status,
    });
  });
  return characterRigView(project, assetKey);
}
