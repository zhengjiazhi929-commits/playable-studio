import { problem } from '../../core/errors.mjs';

const fail = message => { throw problem(422, message, 'INVALID_SCENE_REQUIREMENTS'); };
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const hasId = id => typeof id === 'string' && idPattern.test(id);
const array = (value, label, limit) => {
  if (!Array.isArray(value) || value.length > limit) fail(label + '的条目数无效。');
  return value;
};
function text(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1200) fail('场景要求文字无效。');
  return value.trim();
}

export function normalizeSceneContract(input = {}, assets = []) {
  const { sceneRequirements = {}, spatial = {} } = input;
  if (!sceneRequirements || !spatial || typeof sceneRequirements !== 'object' || typeof spatial !== 'object' ||
      Array.isArray(sceneRequirements) || Array.isArray(spatial)) fail('场景要求格式无效。');
  const refs = new Map();
  for (const asset of assets) {
    const count = asset.instances || 1;
    if (count === 1) refs.set(asset.id, asset.id + '--1');
    for (let i = 1; i <= count; i++) {
      const id = asset.id + '--' + i;
      refs.set(id, id);
    }
  }
  const phases = array(spatial.phases ?? [], '阶段', 24).map(p => ({id: p?.id, ...(p?.name ? {name:text(p.name)} : {})}));
  const floors = array(spatial.floors ?? [], '楼层', 16).map(f => {
    if (!Number.isFinite(f?.y) || Math.abs(f.y) > 1000 || !Array.isArray(f.bounds) || f.bounds.length !== 4 ||
        !f.bounds.every(n => Number.isFinite(n) && Math.abs(n) <= 1000) ||
        f.bounds[0] >= f.bounds[2] || f.bounds[1] >= f.bounds[3]) fail('楼层需要高度和有效的矩形边界。');
    return {id:f.id, y:f.y, bounds:[...f.bounds]};
  });
  for (const rows of [phases, floors])
    if (rows.some(r => !hasId(r.id)) || new Set(rows.map(r => r.id)).size !== rows.length) fail('楼层或阶段标识无效或重复。');
  const defined = (rows, id) => rows.some(r => r.id === id);
  function requirement(row) {
    if (typeof row === 'string') return {text:text(row)};
    if (row?.phase && !defined(phases,row.phase)) fail('场景要求引用了未知阶段。');
    return {text:text(row?.text), ...(row.phase ? {phase:row.phase} : {})};
  }
  const normalizeList = rows => array(rows ?? [], '场景要求', 96).map(requirement);
  const required = normalizeList(sceneRequirements.required);
  const flexible = normalizeList(sceneRequirements.flexible);
  if (flexible.some(f => required.some(r => r.text === f.text && r.phase === f.phase))) fail('同一项不能同时为硬性和可选要求。');
  const rules = array(spatial.rules ?? [], '空间检查', 128).map(rule => {
    if (!rule || !['route','on','facing','visibility'].includes(rule.type)) fail('未知的空间检查类型。');
    const result = {type:rule.type};
    if (rule.phase !== undefined) {
      if (!defined(phases,rule.phase)) fail('空间检查引用了未知阶段。');
      result.phase = rule.phase;
    }
    if (rule.floorId !== undefined) {
      if (!defined(floors,rule.floorId)) fail('空间检查引用了未知楼层。');
      result.floorId = rule.floorId;
    }
    const ids = rule.type === 'route' ? ['fromId','toId'] : rule.type === 'visibility' ? ['objectId'] : ['objectId','targetId'];
    for (const key of ids) {
      if (!refs.has(rule[key])) fail('空间检查需要唯一且存在的实例：' + String(rule[key]));
      result[key] = rule[key];
    }
    if (ids.length === 2 && refs.get(result[ids[0]]) === refs.get(result[ids[1]])) fail('空间关系需要两个不同实例。');
    if (rule.type === 'visibility') {
      if (typeof rule.visible !== 'boolean' || !result.phase) fail('可见性需要阶段和布尔值。');
      result.visible = rule.visible;
    }
    if (rule.type === 'route') for (const key of ['radius','height']) if (rule[key] !== undefined) {
      if (!Number.isFinite(rule[key]) || rule[key] <= 0 || rule[key] > 20) fail('通行尺寸超出范围。');
      result[key] = rule[key];
    }
    if (rule.source) {
      result.source = text(rule.source);
      if (flexible.some(row => row.text === result.source && (!row.phase || !result.phase || row.phase === result.phase)))
        fail('地编可自行决定的事项不能作为强制空间检查。');
    }
    return result;
  });
  // A single native instance has one pose. Different simultaneous parents or
  // facing targets are contradictions even if one rule uses an asset alias.
  for (const phase of phases.length ? phases.map(p => p.id) : [undefined]) {
    const supports = new Map(), facing = new Map(), visibility = new Map();
    for (const rule of rules) {
      if ((rule.phase && rule.phase !== phase) || rule.type === 'route') continue;
      const id = refs.get(rule.objectId);
      const values = rule.type === 'on' ? supports : rule.type === 'facing' ? facing : visibility;
      const target = rule.type === 'visibility' ? rule.visible : refs.get(rule.targetId);
      if (values.has(id) && values.get(id) !== target) fail('同一个实例在同一阶段有互相冲突的' +
        ({on:'支撑面', facing:'朝向', visibility:'可见性'})[rule.type] + '：' + id);
      values.set(id, target);
    }
    const done = new Set();
    for (const start of supports.keys()) {
      const path = new Set();
      let id = start;
      while (supports.has(id) && !done.has(id)) {
        if (path.has(id)) fail('实例之间不能循环支撑：' + id);
        path.add(id);
        id = supports.get(id);
      }
      for (const visited of path) done.add(visited);
    }
  }
  const floorByObjectId = spatial.floorByObjectId ?? {};
  if (typeof floorByObjectId !== 'object' || Array.isArray(floorByObjectId) ||
      Object.entries(floorByObjectId).some(([id,floor]) => !refs.has(id) || !defined(floors,floor)))
    fail('楼层分配需要存在的唯一实例和楼层。');
  const assigned = new Map();
  for (const [id, floor] of Object.entries(floorByObjectId)) {
    const slot = refs.get(id);
    if (assigned.has(slot) && assigned.get(slot) !== floor) fail('同一个实例被分配到两个不同楼层：' + slot);
    assigned.set(slot, floor);
  }
  return {sceneRequirements:{required,flexible}, spatial:{phases,floors,rules,floorByObjectId:{...floorByObjectId}}};
}

const optional = /可由|自行决定|自定|不限|均可|任选|建议|优先考虑|可以自由|可自由|自由摆放|位置未指定/;
const sceneWord = /场景|楼|层|朝向|面向|朝着|摆|放在|置于|靠墙|左侧|右侧|通道|取货|取餐|走到|通行|电梯|地编|动线|镜头|必须|禁止|不得|不能|需要|解锁|可见|隐藏/;
export function localSceneContract(lines, assets) {
  const required = [], flexible = [], rules = [], phases = [];
  const singleAssets = assets.filter(a => a.instances === 1 || !a.instances);
  const upperLevels = singleAssets.filter(a => /^(?:第?二层|第?二楼|2楼|2层)(?:楼层|楼板|平台)?$/.test(a.name));
  const unlock = /解锁后|建好后|建成后/;
  const phase = id => {
    if (!phases.some(p => p.id === id)) phases.push({id, name:id === 'initial' ? '开局' : '解锁后'});
    return id;
  };
  for (const source of new Set(lines.flatMap(line => String(line).split(/[。！？；;\n]/)).map(s => s.trim()).filter(Boolean))) {
    if (!sceneWord.test(source) && !optional.test(source)) continue;
    const clauses = source.split(/[，,](?=[^，,]*(?:可由|自行决定|自定|不限|均可|任选|自由摆放|解锁后|建好后|建成后))/);
    for (const line of clauses) {
      if (optional.test(line)) { flexible.push({text:line}); continue; }
      const row = {text:line};
      if (/开局|初始|解锁前/.test(line) && !unlock.test(line)) row.phase = phase('initial');
      else if (unlock.test(line)) row.phase = phase('unlocked');
      required.push(row);
      const addRule = r => rules.push({...r, ...(row.phase ? {phase:row.phase} : {}), source:line});
      const names = singleAssets.filter(a => line.includes(a.name)).sort((a,b) => line.indexOf(a.name) - line.indexOf(b.name));
      if (row.phase === 'initial' && /只(?:有|显示|开放|出现)(?:第?一[层楼]|1[层楼])/.test(line) && upperLevels.length === 1)
        addRule({type:'visibility',objectId:upperLevels[0].id,visible:false});
      const afterTrigger = row.phase === 'unlocked' ? line.split(unlock).at(-1) : line;
      let visibleObjects = names.filter(a => afterTrigger.includes(a.name));
      if (visibleObjects.length === 0 && /二[层楼]/.test(afterTrigger)) visibleObjects = upperLevels;
      if (visibleObjects.length === 1 && row.phase && /隐藏|不可见|不显示|显示|出现|可见/.test(afterTrigger)) {
        addRule({type:'visibility',objectId:visibleObjects[0].id,visible:!/不可见|不显示|隐藏|不出现/.test(afterTrigger)});
      }
      if (names.length !== 2 || /不得|不能|禁止|不要|不应/.test(line)) continue;
      const [a,b] = names;
      const between = line.slice(line.indexOf(a.name)+a.name.length,line.indexOf(b.name));
      const after = line.slice(line.indexOf(b.name)+b.name.length);
      if (/放在|放到|置于|摆在/.test(between) && /^(?:的)?(?:台面|顶部|上方|上)/.test(after))
        addRule({type:'on',objectId:a.id,targetId:b.id});
      if (/朝向|面向|朝着/.test(between)) addRule({type:'facing',objectId:a.id,targetId:b.id});
      if (/从/.test(line.slice(0,line.indexOf(a.name))) && /(?:到|走向|通往)/.test(between))
        addRule({type:'route',fromId:a.id,toId:b.id});
    }
  }
  if (phases.some(p => p.id === 'unlocked')) phase('initial');
  phases.sort((a,b) => Number(b.id === 'initial') - Number(a.id === 'initial'));
  return normalizeSceneContract({sceneRequirements:{required,flexible},spatial:{rules,phases}},assets);
}

export const contractPrompt = '另外生成 sceneRequirements={required,flexible}。条目为 {text,phase?}，required 记录策划硬性要求，flexible 记录明确留给地编的自由选择；猜测写入 assumptions。生成 spatial={phases:[{id,name}],floors:[{id,y,bounds:[minX,minZ,maxX,maxZ]}],floorByObjectId:{实例ID:楼层ID},rules:[]}。只在需求支持时生成楼层尺寸和几何规则，缺失时留空。rules 支持 on/facing 的 objectId,targetId、route 的 fromId,toId 和可选 floorId,radius,height、visibility 的 objectId,phase,visible。每条带 source 原文和可选 phase，引用实例 id 如 counter--1。';
