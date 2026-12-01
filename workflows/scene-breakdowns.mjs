import { createHash } from 'node:crypto';
import { problem } from '../core/errors.mjs';
import { log, now } from '../core/events.mjs';
import { lastFile } from '../core/task-state.mjs';
import { imageUpload } from '../storage/files.mjs';
import { isSceneAsset } from '../shared/scene-kind.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');

export function saveSceneBreakdown(repo, projectId, input) {
  const { sceneKey, conceptArtifactId, baseVersion, mode, note = '' } = input;
  if (typeof sceneKey !== 'string' || !sceneKey || typeof conceptArtifactId !== 'string' || !conceptArtifactId ||
      !Number.isSafeInteger(baseVersion) || baseVersion < 0)
    throw problem(400, '请提供场景、来源概念图和当前方案版本。');
  const scene = repo.get(projectId).spec?.assets?.find(item => item.id === sceneKey);
  if (!scene) throw problem(404, '找不到这项场景。');
  if (!isSceneAsset(scene)) throw problem(422, '只有场景可以提交场景资产分解方案。');
  if (!['split', 'whole'].includes(mode) || typeof note !== 'string' || note.length > 3000)
    throw problem(422, '请选择场景拆解或整体布局，备注限 3000 字以内。');
  if (!Array.isArray(input.assetNames) || input.assetNames.length > 48 ||
      input.assetNames.some(name => typeof name !== 'string' || !name.trim() || name.trim().length > 100))
    throw problem(422, '请提供场景资产名称清单，每个名称最多 100 字。');
  const assetNames = input.assetNames.map(name => name.trim().normalize('NFC'));
  if (new Set(assetNames).size !== assetNames.length || (mode === 'split' && !assetNames.length) ||
      (mode === 'whole' && assetNames.length))
    throw problem(422, '场景拆解需要填写不重复的资产名称。整体布局的清单应为空。');
  const image = input.image ? imageUpload(input.image) : null;
  if (mode === 'split' && !image) throw problem(422, '请上传场景资产分解总图。');
  const files = input.assetImages ?? [];
  if (!Array.isArray(files) || files.length > assetNames.length ||
      new Set(files.map(file => file?.name)).size !== files.length ||
      files.some(file => !assetNames.includes(file?.name)))
    throw problem(422, '每张独立资产图应对应清单中的一项场景资产。');
  const assetFiles = files.map(file => ({ name: file.name, ...imageUpload(file.image) }));
  if (assetFiles.reduce((sum, file) => sum + file.bytes.length, image?.bytes.length ?? 0) > 30 * 1024 * 1024)
    throw problem(413, '同一场景方案的图片合计最多 30 MB。');
  const signature = digest(JSON.stringify([conceptArtifactId, mode, assetNames, note.trim(), image && digest(image.bytes),
    assetFiles.map(({ name, bytes }) => [name, digest(bytes)])]));

  return repo.change(projectId, project => {
    const concept = lastFile(project, 'concept', sceneKey);
    const concepts = project.artifacts.filter(item => item.kind === 'concept' && item.assetKey === sceneKey);
    const version = baseVersion + 1;
    (project.sceneBreakdowns ??= []).push({
      sceneKey, version, conceptArtifactId, conceptVersion: concept.version ?? concepts.indexOf(concept) + 1,
      conceptUrl: concept.url, mode, assetNames, note: note.trim(), url: image ? repo.saveFile(image.bytes, image.mime) : null,
      assetImages: assetFiles.map(file => ({ name: file.name, url: repo.saveFile(file.bytes, file.mime) })),
      reviewStatus: 'pending', createdAt: now(), signature,
    });
    log(project, 'manual', scene.name + '的场景分解方案 v' + version +
      (mode === 'whole' ? ' 已记录整体布局。' : ' 已保存 ' + assetNames.length + ' 项场景资产。'),
      'scene-breakdown:' + sceneKey, { step: 'scene-breakdown', sceneKey, version, conceptArtifactId });
  }, project => {
    if (project.status !== 'draft') throw problem(409, '请在项目规格核对阶段修改场景方案。');
    const current = project.spec?.assets?.find(item => item.id === sceneKey);
    if (!isSceneAsset(current) || lastFile(project, 'concept', sceneKey)?.id !== conceptArtifactId)
      throw problem(409, '场景或来源概念图已发生变化，请刷新后再修改。');
    const previous = project.sceneBreakdowns?.findLast(item => item.sceneKey === sceneKey);
    if (previous?.version === baseVersion + 1 && previous.signature === signature) return false;
    if ((previous?.version ?? 0) !== baseVersion)
      throw problem(409, '此场景已有较新的分解方案，请刷新后再修改。');
    return true;
  }) ?? repo.get(projectId);
}
