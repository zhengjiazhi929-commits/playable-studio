import { askModel } from '../../capabilities/models/gateway.mjs';
import { assetRequirements, clean, lacksAppearanceApproval } from '../../assets/asset-requirements.mjs';
import { LABELS } from './parse-spec.mjs';
const compact = (s) => String(s).toLowerCase().replace(/\s+/g, '');
const set = (items) => [...new Set(items.filter(Boolean))];

function descriptionOf(card) {
  return [card.name, ...(card.tags || []), card.description, ...clean(card.requirements?.details)]
    .filter(Boolean)
    .join(' ');
}
export function checkCandidate(asset, card, project) {
  const request = assetRequirements(asset.requirements, asset.name + ' ' + (asset.description || ''));
  const revised = card.approval?.featureEvidence === 'unverified-after-revision';
  const text = revised ? '' : descriptionOf(card);
  const actual = assetRequirements(revised ? {} : card.requirements, text);
  const conflicts = [],
    unknown = [];
  if (
    revised &&
    (Object.values(request).some((values) => values.length) ||
      (asset.description && asset.description !== asset.name))
  )
    unknown.push('返修后的细节尚无独立标注');
  const missing = asset.parts.filter((part) => !card.parts?.includes(part));
  if (missing.length) conflicts.push('缺少模型节点 ' + missing.join('、'));
  if (
    asset.kind &&
    card.kind &&
    asset.kind !== 'prop' &&
    card.kind !== 'prop' &&
    LABELS.has(asset.kind) &&
    LABELS.has(card.kind) &&
    asset.kind !== card.kind
  )
    conflicts.push('用途类别不同');
  for (const color of request.excludedColors)
    if (actual.colors.includes(color)) conflicts.push('含禁止配色 ' + color);
  for (const color of request.colors) {
    if (actual.excludedColors.includes(color) || (actual.colors.length && !actual.colors.includes(color)))
      conflicts.push('配色不符 ' + color);
    else if (!actual.colors.includes(color)) unknown.push('缺少配色证据 ' + color);
  }
  if (request.excludedColors.length && !actual.colors.length && !actual.excludedColors.length)
    unknown.push('禁止配色未核实');
  const matchesUse = (documented, use) => documented.some((v) => compact(v).includes(compact(use)));
  for (const use of request.uses) {
    if (matchesUse(actual.excludedUses, use)) conflicts.push('候选禁止所需用途 ' + use);
    else if (matchesUse(actual.uses, use)) continue;
    else if (actual.uses.length) conflicts.push('用途不符 ' + use);
    else unknown.push('用途待核对 ' + use);
  }
  for (const use of request.excludedUses) {
    if (matchesUse(actual.uses, use)) conflicts.push('候选具有禁止用途 ' + use);
    else if (!matchesUse(actual.excludedUses, use) && !actual.uses.length)
      unknown.push('禁止用途待核对 ' + use);
  }
  for (const detail of request.details)
    if (!compact(text).includes(compact(detail))) unknown.push('特征待核对 ' + detail);
  if (project.mode === 'connected' && (!card.styleVersion || card.styleVersion !== project.styleVersion))
    unknown.push('项目风格版本待核对');
  if (lacksAppearanceApproval(card))
    unknown.push('旧模型缺少外观验收记录');
  return { conflicts, unknown, compatible: !conflicts.length };
}
function reuse(card, method, reason) {
  return {
    status: 'reuse',
    id: card.id,
    version: card.version,
    url: card.url,
    name: card.name,
    method,
    reason,
  };
}
export async function matchAsset(asset, project, search, env, judge = askModel) {
  if (asset.reusePolicy === 'new')
    return { status: 'new', method: '需求约束', reason: '需求明确要求新做此模型。' };
  const requirements = assetRequirements(asset.requirements, asset.name + ' ' + (asset.description || ''));
  const query = set([
    asset.name,
    asset.description,
    ...requirements.colors,
    ...requirements.excludedColors.map((c) => '禁用 ' + c),
    ...requirements.uses,
    ...requirements.excludedUses.map((u) => '禁止用于 ' + u),
    ...requirements.details,
    ...asset.parts,
    project.styleVersion,
  ]).join(' ');
  const { assets: cards, method, semanticProvider } = await search.find(query, {
    name: asset.name,
    connected: project.mode === 'connected',
    limit: 12,
  });
  const candidates = cards
    // A Chinese paraphrase can have high BGE cosine similarity but little keyword overlap.
    // Let the best of those candidates reach the review below, without relaxing automatic adoption.
    .filter((c, rank) => c.exact || c.score >= 0.58 ||
      (semanticProvider === 'bge' && rank < 3 && c.semantic >= 0.58))
    .map((card) => ({
      card,
      assessment: checkCandidate(asset, card, project),
    }))
    .filter((entry) => entry.assessment.compatible);
  if (!candidates.length) return { status: 'new', method, reason: '未检索到符合硬性要求的模型。' };
  const literal = candidates.find(({ card, assessment }) => card.exact && !assessment.unknown.length);
  const descriptive =
    Object.values(requirements).some((list) => list.length) ||
    Boolean(asset.description && asset.description !== asset.name);
  if (literal && !descriptive) return reuse(literal.card, method, '名称和模型节点与项目要求相符。');

  const options = candidates.map(({ card, assessment }) => ({
    id: card.id,
    version: card.version,
    name: card.name,
    score: card.score,
    parts: card.parts,
    description: card.description,
    tags: card.tags,
    requirements: card.requirements,
    styleVersion: card.styleVersion,
    compatible: true,
    unknown: assessment.unknown,
  }));
  let reason = '候选用途或外观需要确认。';
  if (project.mode === 'connected') {
    const verdict = await judge(
      env,
      'main',
      '你是制作规划 Agent。逐条对照需求和候选卡片中的证据，检查外观、颜色、用途、所需模型节点及项目风格。输出 decision（reuse、review 或 new）、id 和 reason。硬性要求不符选 new；缺乏证据选 review。禁止从候选名称猜测未记录的特征。',
      { request: asset, requirements, candidates: options, styleVersion: project.styleVersion },
    );
    reason = String(verdict.reason || reason).slice(0, 300);
    if (verdict.decision === 'new') return { status: 'new', method, reason };
    const selected = candidates.find(({ card }) => card.id === verdict.id);
    if (
      verdict.decision === 'reuse' &&
      selected &&
      !selected.assessment.unknown.length &&
      (selected.card.exact || selected.card.score >= 0.82)
    ) {
      return reuse(selected.card, method, reason);
    }
  } else if (
    literal &&
    (!asset.description ||
      asset.description === asset.name ||
      compact(descriptionOf(literal.card)).includes(compact(asset.description)))
  ) {
    return reuse(literal.card, method, '明确要求已在资产卡片中核实。');
  }
  return { status: 'review', method, candidates: options, reason };
}
