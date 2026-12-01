import { contractPrompt, localSceneContract, normalizeSceneContract } from './scene-requirements.mjs';
import { problem } from '../../core/errors.mjs';
import { askModel } from '../../capabilities/models/gateway.mjs';
import { assetRequirements } from '../../assets/asset-requirements.mjs';
import { isCharacterAsset } from '../../shared/character-kind.js';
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
function sourceForAsset(brief, names) {
  const evidence = [];
  let active = false;
  for (const clause of brief.toLowerCase().split(/[，,。、；;\n]|以及|和|与|旁(?:边)?(?:摆|放|有)/)) {
    const refers = names.some((name) => clause.includes(name.toLowerCase()));
    const continuation =
      /^(?:\s*)(?:不能|禁用|禁止|不要|不得|不可|必须|用途|用于|用来|要用|材质|颜色|造型|不复用|需要新做|炉门|抽屉|柜门)/.test(
        clause,
      );
    const otherAsset = terms.some(
      ([, , aliases]) => aliases.some((alias) => clause.includes(alias)) && !refers,
    );
    active = refers || (active && !otherAsset && continuation);
    if (active) evidence.push(clause);
  }
  return evidence.join('，');
}
function forceNew(text) {
  return text
    .split(/[，,。；;\n]/)
    .some(
      (clause) =>
        /(?:新做|新制|重新制作|不得复用|禁止复用|不允许复用|不复用)/.test(clause) &&
        !/(?:不(?:需(?:要)?)?|无需)新做|如果|若|是否|可以新做|没有.{0,24}(?:就|再)新做|缺少.{0,20}再新做/.test(
          clause,
        ),
    );
}
const movableParts = [
  ['drawer', '抽屉'],
  ['door', '炉门|柜门|箱门'],
  ['lid', '盖子|顶盖'],
  ['wheel', '轮子|车轮'],
];
function explicitOverlapPairs(brief, assets) {
  const pairs = [];
  for (const clause of brief.split(/[，,。；;\n]/)) {
    if (/(?:不|禁止|避免|分开|隔开)/.test(clause)) continue;
    const mentioned = assets.filter((a) =>
      [a.name, ...(LABELS.get(a.kind)?.tags || [])].some((n) => clause.includes(n)),
    );
    if (mentioned.length !== 2) continue;
    const [first, second] = mentioned;
    const betweenNames = mentioned.some((a, i) => {
      const b = mentioned[1 - i];
      const from = clause.indexOf(a.name),
        to = clause.lastIndexOf(b.name);
      return (
        from >= 0 &&
        to > from &&
        /(?:放|摆|叠|置|摞)(?:在|到|于)?$/.test(clause.slice(from + a.name.length, to)) &&
        /^(?:顶上|顶部|上方|上面|上)/.test(clause.slice(to + b.name.length))
      );
    });
    if (betweenNames || /(?:叠放|堆叠|叠在一起|上下堆放|允许重叠)/.test(clause))
      pairs.push([first.id, second.id]);
  }
  return pairs;
}
function count(brief, word) {
  const idx = brief.indexOf(word);
  const m = brief
    .slice(Math.max(0, idx - 8), idx)
    .match(
      /(\d{1,2}|[一两二三四五六七八九十])[个台张把棵套只座款份]?(?:[红蓝绿黄白黑灰橙粉棕紫金银]色?的?)?\s*$/,
    );
  return Math.min(12, Math.max(1, Number(m?.[1]) || amountText[m?.[1]] || 1));
}
// Stable slot IDs are owned by the planner and survive model replacement.
export function sceneItemsFor(spec) {
  const declared = spec.sceneItems ?? [];
  const byAsset = new Map();
  if (!Array.isArray(declared)) throw problem(422, '场景制作清单应为数组。');
  for (const item of declared) {
    if (!spec.assets.some((a) => a.id === item?.assetKey) || byAsset.has(item.assetKey))
      throw problem(422, '场景制作清单的资产引用无效或重复。');
    byAsset.set(item.assetKey, item);
  }
  return spec.assets.map((asset) => {
    const item = byAsset.get(asset.id) || {};
    const instances = asset.instances ?? 1;
    if (!Number.isInteger(instances) || instances < 1 || instances > 96)
      throw problem(422, '场景制作清单的实例数量无效。');
    const instanceIds = Array.from({ length: instances }, (_, i) => asset.id + '--' + (i + 1));
    if (
      (item.instances != null && item.instances !== instances) ||
      (item.instanceIds != null &&
        (!Array.isArray(item.instanceIds) ||
          item.instanceIds.length !== instances ||
          !instanceIds.every((id, i) => item.instanceIds[i] === id)))
    )
      throw problem(422, '场景制作清单与资产实例不一致。');
    const names = [asset.name || asset.id, ...(LABELS.get(asset.kind)?.tags || [])];
    const refers = (line) => names.some((name) => line.toLowerCase().includes(name.toLowerCase()));
    const scoped = (lines = []) => lines.filter((line) => typeof line === 'string' && refers(line));
    const requirements = scoped(
      (spec.sceneNotes || []).flatMap((line) => String(line).split(/[，,。；;\n]/)),
    );
    const layoutNotes = lines(
      item.layoutNotes ??
        requirements.filter((line) => /放|摆|靠|朝|左|右|前|后|上|下|通道|间距|位于|镜头|墙角/.test(line)),
    );
    const acceptance = lines([
      ...lines(item.acceptance ?? scoped(spec.acceptance)),
      (asset.name || asset.id) + '在场景中有 ' + instances + ' 个实例，均已绑定选定模型。',
    ]);
    return { assetKey: asset.id, instances, instanceIds, layoutNotes, acceptance: [...new Set(acceptance)] };
  });
}
function lines(input) {
  return Array.isArray(input) ? input.slice(0, 24).map((x) => String(x).slice(0, 260)) : [];
}
export function validateSpec(raw) {
  if (!raw || !Array.isArray(raw.assets) || !raw.assets.length || raw.assets.length > 24)
    throw problem(422, '请给出 1–24 项具体的模型需求。');
  const ids = new Set();
  const assets = raw.assets.map((a, i) => {
    if (typeof a?.name !== 'string' || !a.name.trim() || a.name.length > 80)
      throw problem(422, '资产名称无效。');
    const id = a.id || 'asset-' + (i + 1);
    if (!/^[a-z][a-z0-9_-]{0,40}$/.test(id) || ids.has(id)) throw problem(422, '资产标识无效或重复。');
    ids.add(id);
    const kind = /^[a-z][a-z0-9_-]{0,30}$/.test(a.kind) ? a.kind : 'prop';
    const parts = Array.isArray(a.parts) && a.parts.length ? a.parts : partDefaults(kind);
    if (parts.length > 24 || parts.some((p) => typeof p !== 'string' || p.length > 64 || !p.trim()))
      throw problem(422, '模型节点要求无效。');
    if (a.targetDimensions !== undefined && (!Array.isArray(a.targetDimensions) || a.targetDimensions.length !== 3 ||
        !a.targetDimensions.every(n => Number.isFinite(n) && n > 0 && n <= 1000)))
      throw problem(422, '模型参考尺寸需要三个正数，以米为单位。');
    const instances = a.instances ?? 1;
    if (!Number.isInteger(instances) || instances < 1 || instances > 12)
      throw problem(422, '每种模型需 1–12 个场景实例。');
    return {
      id,
      name: a.name.trim(),
      kind,
      parts: [...new Set(parts)],
      instances,
      ...(a.targetDimensions ? {targetDimensions: [...a.targetDimensions]} : {}),
      description: String(a.description || a.name).slice(0, 1000),
      requirements: assetRequirements(a.requirements, String(a.description || a.name)),
      reusePolicy: a.reusePolicy === 'new' || forceNew(String(a.description || '')) ? 'new' : 'auto',
    };
  });
  if (assets.reduce((n, a) => n + a.instances, 0) > 80)
    throw problem(422, '本版每个场景最多支持 80 个实例。');
  const overlapPairs = [];
  const seen = new Set();
  if (raw.overlapPairs != null && !Array.isArray(raw.overlapPairs))
    throw problem(422, '叠放关系需要资产 ID 对。');
  for (const pair of raw.overlapPairs || []) {
    if (!Array.isArray(pair) || pair.length !== 2 || pair[0] === pair[1] || pair.some((id) => !ids.has(id)))
      throw problem(422, '叠放关系引用无效。');
    const key = [...pair].sort().join('/');
    if (!seen.has(key)) {
      seen.add(key);
      overlapPairs.push(pair);
    }
  }
  return {
    revision: 1,
    ...normalizeSceneContract(raw, assets),
    summary: String(raw.summary || '').slice(0, 1500),
    assets,
    overlapPairs,
    sceneItems: sceneItemsFor({
      ...raw,
      assets,
      sceneNotes: lines(raw.sceneNotes),
      acceptance: lines(raw.acceptance),
    }),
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
      '你是制作规划 Agent，从需求单提取美术制作规格。生成 summary、rules、sceneNotes、acceptance、assumptions 以及 assets。每款模型一项，每项 id 为英文小写字母数字或横线，name 中文，kind（environment/character/oven/counter/apple/coffee/prop 等）、instances 整数、parts、description。按场景列出可独立摆放或复用的资产。整场环境用 environment。角色和道具各自用整张概念图生成一个模型；parts 仅列需求明确要求单独控制的 3D 节点，原文明示完整宽高深时写入 targetDimensions=[宽,高,深]（米），无尺寸时省略。普通整件用 ["body"]。需要角色动作的人物模型用 character；招聘地贴、人物立牌等道具用 prop。每项 requirements 包含原文明示的 colors、excludedColors、uses、excludedUses、details（外观与材质），均为字符串数组。要求该模型新做或禁用复用时写 reusePolicy=new。输出 sceneItems，每项用 assetKey 引用资产，并给 layoutNotes（此物件的布局要求）和 acceptance（此物件的验收条件），实例 ID 由后端分配。只对明确许可的叠放对象输出 overlapPairs（二元素资产 ID 数组的列表）。区分原文和推断。' + contractPrompt,
      { brief },
    );
    const spec = validateSpec(result);
    if (!result.sceneRequirements && !result.spatial) Object.assign(spec, localSceneContract([brief], spec.assets));
    for (const a of spec.assets) {
      const source = sourceForAsset(brief, [a.name, ...(LABELS.get(a.kind)?.tags || [])]);
      a.requirements = assetRequirements(a.requirements, source);
      if (forceNew(source)) a.reusePolicy = 'new';
    }
    const localPairs = explicitOverlapPairs(brief, spec.assets);
    for (const pair of localPairs)
      if (!spec.overlapPairs.some((p) => p.includes(pair[0]) && p.includes(pair[1])))
        spec.overlapPairs.push(pair);
    return spec;
  }
  const assets = [];
  for (const [kind, name, tags] of terms) {
    const hit = tags.find((t) => brief.toLowerCase().includes(t));
    if (!hit) continue;
    const source = sourceForAsset(brief, tags);
    const requirements = assetRequirements({}, source);
    requirements.details = [
      ...new Set(source.match(/木质|不锈钢|玻璃|陶瓷|金属|塑料|圆形|方形|哑光|磨砂|镂空/g) || []),
    ];
    const parts = partDefaults(kind);
    for (const [key, part] of movableParts) {
      if (
        new RegExp(
          '(?:独立|可动|可开合|活动).{0,6}(?:' + part + ')|(?:' + part + ').{0,6}(?:独立|可动|可开合|可打开)',
        ).test(source)
      )
        parts.push(key);
    }
    const simple = tags.some(
      (alias) =>
        source.endsWith(alias) &&
        /^(?:需要|摆放|放置|放|摆|有|需要制作|一个|一台|[一二三四五六七八九十两0-9]+[个张台把棵只座款份套]?|\s)*$/.test(
          source.slice(0, -alias.length),
        ),
    );
    assets.push({
      id: kind,
      name,
      kind,
      parts,
      instances: count(brief, hit),
      requirements,
      reusePolicy: forceNew(source) ? 'new' : 'auto',
      description: simple ? name : source,
    });
  }
  const explicit = brief.match(/(?:^|\n)\s*(?:资产|模型|道具)(?:清单)?[：:]([^\n。]+)/);
  for (const item of (explicit?.[1] || '').split(/[，,、；;]/)) {
    const name = item.trim();
    if (name && !terms.some((t) => t[2].some((s) => name.includes(s)))) {
      const kind = isCharacterAsset({ name }) ? 'character' : 'prop';
      assets.push({ id: 'prop-' + assets.length, name, kind, parts: ['body'], instances: 1 });
    }
  }
  if (!assets.length)
    throw problem(
      422,
      '本地解析无法识别道具，请在需求末尾添加一行「资产：道具一、道具二」，再重新开始。',
      'BRIEF_NEEDS_DETAIL',
    );
  return validateSpec({
    summary: brief,
    ...localSceneContract([brief], assets),
    assets,
    overlapPairs: explicitOverlapPairs(brief, assets),
    rules: [],
    sceneNotes: brief
      .split(/[。\n]/)
      .filter(Boolean)
      .slice(0, 6),
    acceptance: ['已选资产和正式模型均可加载', '模型替换保留实例摆放与交互锚点', '可保存并重新打开场景'],
    assumptions: ['本地规则提取；没有专门布局指令时采用样例布局。'],
  });
}
