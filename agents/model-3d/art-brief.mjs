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
      description: asset.name + '。以完整资产呈现。模型节点要求为' + asset.parts.join('、') + '。',
      parts: asset.parts,
      referenceIds: p.references.map((r) => r.url),
    };
  const response = await askModel(
    env,
    'art',
    '你是 3D 美术 Agent。根据项目风格 Skill 和参考图写整件资产的制作单，描述轮廓、比例、配色、材质和视角。概念图展示完整物件。对需求指定的活动部件，说明其位置和动作，供同一模型保留相应节点。输出 description。',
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
