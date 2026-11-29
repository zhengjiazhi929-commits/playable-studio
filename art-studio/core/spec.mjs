import { problem } from './db.mjs';
import { askModel } from './gateway.mjs';
const terms = [
  ['counter', '柜台', ['柜台', '工作台', '收银台', '操作台', '服务台', '料理台', 'counter']],
  ['oven', '烤箱', ['烤箱', '烤炉', '烘焙炉', '烘烤机', 'oven']],
  ['coffee', '咖啡机', ['咖啡机', '咖啡设备', '咖啡壶', 'coffee machine']],
  ['apple', '苹果', ['苹果', 'apple']],
  ['table', '餐桌', ['餐桌', '桌子', '饭桌', 'table']],
  ['fridge', '冰箱', ['冰箱', '冰柜', 'fridge']],
  ['shelf', '货架', ['货架', '置物架', '展示架', 'shelf']],
  ['chair', '椅子', ['椅子', '椅凳', '凳子', 'chair']],
  ['plant', '盆栽', ['盆栽', '绿植', '室内植物', 'plant']],
];
export const LABELS = new Map(terms.map(([k, n, tags]) => [k, { name: n, tags }]));
const partDefaults = (k) => (k === 'oven' ? ['body', 'door'] : ['body']);
const amountText = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function count(brief, word) {
  const idx = brief.indexOf(word);
  const m = brief
    .slice(Math.max(0, idx - 8), idx)
    .match(/(\d{1,2}|[一两二三四五六七八九十])[个台张把棵套只座款份]?\s*$/);
  return Math.min(12, Math.max(1, Number(m?.[1]) || amountText[m?.[1]] || 1));
}
export function validateSpec(raw) {
  if (!raw || !Array.isArray(raw.assets) || !raw.assets.length || raw.assets.length > 24)
    throw problem(422, '请给出 1–24 项具体的模型需求。');
  const ids = new Set();
  const assets = raw.assets.map((a, i) => {
    if (!a?.name?.trim() || a.name.length > 80) throw problem(422, '资产名称无效。');
    const id = a.id || 'asset-' + (i + 1);
    if (!/^[a-z][a-z0-9_-]{0,40}$/.test(id) || ids.has(id)) throw problem(422, '资产标识无效或重复。');
    ids.add(id);
    const kind = /^[a-z][a-z0-9_-]{0,30}$/.test(a.kind) ? a.kind : 'prop';
    const parts = Array.isArray(a.parts) && a.parts.length ? a.parts : partDefaults(kind);
    if (parts.length > 24 || parts.some((p) => typeof p !== 'string' || p.length > 64 || !p.trim()))
      throw problem(422, '分件要求无效。');
    const instances = a.instances ?? 1;
    if (!Number.isInteger(instances) || instances < 1 || instances > 12)
      throw problem(422, '每种模型需 1–12 个场景实例。');
    return {
      id,
      name: a.name.trim(),
      kind,
      parts: [...new Set(parts)],
      instances,
      description: String(a.description || a.name).slice(0, 1000),
    };
  });
  if (assets.reduce((n, a) => n + a.instances, 0) > 80)
    throw problem(422, '本版每个场景最多支持 80 个实例。');
  function lines(v) {
    return Array.isArray(v) ? v.slice(0, 24).map((x) => String(x).slice(0, 260)) : [];
  }
  return {
    revision: 1,
    summary: String(raw.summary || '').slice(0, 1500),
    assets,
    rules: lines(raw.rules),
    acceptance: lines(raw.acceptance),
    sceneNotes: lines(raw.sceneNotes),
    assumptions: lines(raw.assumptions),
  };
}
export async function parseSpec(brief, mode, env) {
  if (mode === 'connected') {
    const result = await askModel(
      env,
      'main',
      '你是主 Agent，从需求单提取美术制作规格。生成 summary、rules、sceneNotes、acceptance、assumptions 以及 assets。每款模型一项，每项 id 为英文小写字母数字或横线，name 中文，kind（oven/counter/apple/coffee/prop 等）、instances 整数、parts 英文部件清单、description。明确原文和推断，勿凭空补玩法。',
      { brief },
    );
    return validateSpec(result);
  }
  const assets = [];
  for (const [kind, name, tags] of terms) {
    const hit = tags.find((t) => brief.toLowerCase().includes(t));
    if (!hit) continue;
    assets.push({ id: kind, name, kind, parts: partDefaults(kind), instances: count(brief, hit) });
  }
  const explicit = brief.match(/(?:^|\n)\s*(?:资产|模型|道具)(?:清单)?[：:]([^\n。]+)/);
  for (const item of (explicit?.[1] || '').split(/[，,、；;]/)) {
    const name = item.trim();
    if (name && !terms.some((t) => t[2].some((s) => name.includes(s))))
      assets.push({ id: 'prop-' + assets.length, name, kind: 'prop', parts: ['body'], instances: 1 });
  }
  if (!assets.length)
    throw problem(
      422,
      '本地解析无法识别道具，请在需求末尾添加一行「资产：道具一、道具二」，再重新开始。',
      'BRIEF_NEEDS_DETAIL',
    );
  return validateSpec({
    summary: brief,
    assets,
    rules: [],
    sceneNotes: brief
      .split(/[。\n]/)
      .filter(Boolean)
      .slice(0, 6),
    acceptance: ['已选资产和正式模型均可加载', '模型替换保留实例摆放与交互锚点', '可保存并重新打开场景'],
    assumptions: ['本地规则提取；没有专门布局指令时采用样例布局。'],
  });
}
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
