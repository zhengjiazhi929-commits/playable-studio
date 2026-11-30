import { askModel } from '../../capabilities/models/gateway.mjs';
import { problem } from '../../core/errors.mjs';

export async function artBrief(asset, p, env, images = []) {
  const context = {
    asset,
    styleVersion: p.styleVersion,
    references: p.references.map((r) => ({ name: r.name, url: r.url })),
    requirements: p.spec.sceneNotes,
  };
  if (p.mode === 'local')
    return {
      description: asset.name + '。本地工程样例；主体完整，分件：' + asset.parts.join('、'),
      parts: asset.parts,
      referenceIds: p.references.map((r) => r.url),
    };
  const response = await askModel(
    env,
    'art',
    '你是 3D 美术 Agent。根据项目风格 Skill 及随请求附上的参考图写制作单。逐项描述轮廓、比例、配色、材质、视角、分件。输出 description。',
    { ...context, skill: p.styleRules },
    images,
  );
  if (typeof response.description !== 'string' || !response.description.trim())
    throw problem(502, '美术描述缺失。');
  return {
    description: response.description.slice(0, 3000),
    parts: asset.parts,
    referenceIds: p.references.map((r) => r.url),
  };
}
