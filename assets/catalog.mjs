import { createHash } from 'node:crypto';
import { problem } from '../core/errors.mjs';
import { LABELS } from '../agents/planning/parse-spec.mjs';
import { makeModel, makeParts, validateModel } from '../capabilities/tools/model-production/tools.mjs';
import { assetRequirements } from './asset-requirements.mjs';

export function seedCatalog(repo) {
  for (const kind of ['counter', 'plant']) {
    const id = 'sample-' + kind;
    if (repo.cards().some((a) => a.id === id)) continue;
    const { name, tags } = LABELS.get(kind),
      a = { id, name, kind, parts: ['body'] };
    const bytes = makeModel(a, makeParts(a)),
      evidence = validateModel(bytes, a);
    if (!evidence.ok) throw Error('样例模型校验失败：' + JSON.stringify(evidence.issues));
    repo.putCard({
      ...a,
      tags,
      version: 1,
      source: 'fixture',
      description: name + '，可摆放的本地工程样例',
      url: repo.saveFile(bytes, 'model/gltf-binary'),
      evidence: evidence.evidence,
    });
  }
}

export function getAssetVersion(repo, id, version) {
  const card = repo.cards().find((item) => item.id === id && item.version === version);
  if (!card) throw problem(404, '找不到资产版本。');
  return card;
}

export function importAsset(repo, input) {
  const name = String(input.name || '')
    .trim()
    .slice(0, 80);
  const src = input.file?.dataUrl ?? input.dataUrl ?? '';
  const m = /^data:[^;,]*;base64,([a-zA-Z0-9+/=]+)$/.exec(src);
  if (!name || !m) throw problem(400, '请输入模型名称并选择 GLB 文件。');
  const bytes = Buffer.from(m[1], 'base64');
  if (bytes.length > 32 * 1024 * 1024) throw problem(413, '单个 GLB 最大为 32 MB。');
  const parts = input.parts ?? ['body'],
    tags = input.tags ?? [];
  if (
    ![parts, tags].every(
      (arr) =>
        Array.isArray(arr) &&
        arr.length <= 32 &&
        arr.every((v) => typeof v === 'string' && v.trim() && v.length <= 80),
    )
  )
    throw problem(400, '分件或标签格式无效。');
  const asset = {
    name,
    kind: String(input.kind || 'prop').slice(0, 40),
    parts: parts.length ? parts : ['body'],
  };
  const validation = validateModel(bytes, asset);
  if (!validation.ok) throw problem(422, '模型校验失败：' + validation.issues.join('；'));
  return repo.transaction(() => {
    const id =
      input.assetId || 'lib-' + createHash('sha256').update(name).update(bytes).digest('hex').slice(0, 20);
    if (!/^lib-[a-z0-9_-]{1,64}$/.test(id)) throw problem(400, '资产标识无效。');
    const prev = repo.cards().find((c) => c.id === id);
    if (input.assetId && (!prev || prev.version !== input.expectedVersion))
      throw problem(409, '资产版本已经变化，请重新选择。');
    const url = repo.saveFile(bytes, 'model/gltf-binary');
    if (prev?.url === url && !input.assetId) return prev;
    return repo.putCard({
      ...asset,
      id,
      version: (prev?.version || 0) + 1,
      tags,
      description: String(input.description || name).slice(0, 1000),
      requirements: assetRequirements(input.requirements),
      styleVersion: String(input.styleVersion || '').slice(0, 120),
      url,
      source: 'upload',
      evidence: validation.evidence,
    });
  });
}
