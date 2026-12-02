import { localSceneContract, normalizeSceneContract } from '../agents/planning/scene-requirements.mjs';
import { LABELS, parseSpec, sceneItemsFor, validateSpec } from '../agents/planning/parse-spec.mjs';
import { matchAsset } from '../agents/planning/decide-reuse.mjs';
import { problem } from '../core/errors.mjs';
import { log, newId, now } from '../core/events.mjs';
import { initialNotes } from './scene-control.mjs';

const fields = { rules: 'rules', layout: 'sceneNotes', acceptance: 'acceptance' };

export function conversationMessage(role, content, extra = {}) {
  return { id: newId(), role, content, createdAt: now(), ...extra };
}

export function conversationFor(p) {
  return p.conversation ??= [conversationMessage('user', p.brief, { createdAt: p.createdAt })];
}

function offlineSpec(brief, parsed) {
  const sentences = brief.split(/[。！？；;\n]+/).map(s => s.trim()).filter(Boolean);
  // Split at an explicit next action. Conditions and their consequences stay together.
  const nextAction = /[，,]\s*(?=(?:(?:玩家|然后|接着|随后|最后|再|并)\s*)*(?:(?:[^，,。]{1,8}后)\s*)?(?:点击|点按|点(?=[\u3400-\u9fff])|拖动|拖拽|拖放|滑动|长按|双击|跳跃|冲过|上架|放入|领取|交付|收集|拾取))/;
  const rules = sentences.filter(s => /玩家|点击|拖动|拖拽|滑动|长按|获胜|通关|失败条件|倒计时|得分|玩法[：:]/.test(s))
    .flatMap(s => /^(?:如果|若|当|只有|只要)/.test(s) ? [s] : s.split(nextAction));
  const clauses = sentences.flatMap(s => s.split(/[，,]/)).map(s => s.trim()).filter(Boolean);
  const sceneNotes = clauses.filter(s =>
    /镜头|机位|视角|俯视|侧视|灯光|光照|摆放|(?:放|在|靠|置于|放置在)(?:最)?[左右前后]|沿墙|通道|走廊|间距|叠放|叠在|放在.*(?:上面|顶部|上方)/.test(s));
  const checks = clauses.filter(s => /验收|应能|必须|单独.*(?:转动|打开|开合)|独立.*(?:开合|旋转|打开)|不穿(?:插|模)|(?:看清|看得到)/.test(s));
  const assets = parsed.assets.map(a => {
    const alias = LABELS.get(a.kind)?.tags.find(name => brief.includes(name));
    return !brief.includes(a.name) && alias ? { ...a, name: alias } : a;
  });
  const summary = rules.slice(0, 3).join('，');
  const spec = { ...parsed, ...localSceneContract([brief],assets),
    summary: summary ? (summary.length > 160 ? summary.slice(0, 159) + '…' : summary) : parsed.summary,
    assets, rules, sceneNotes, acceptance: [...new Set([...checks, ...parsed.acceptance])] };
  // Remove generated per-object clauses inherited from the unsorted offline brief.
  delete spec.sceneItems;
  spec.sceneItems = sceneItemsFor(spec);
  return spec;
}

export function assertEditable(p, revision) {
  if (p.status !== 'draft' || !p.plannedAt) throw problem(409, '请在首轮规划完成后、开始制作前修改规格。');
  if (p.spec.revision !== revision) throw problem(409, '规格已更新，请刷新后重新提交。');
}

function textList(values) {
  if (!Array.isArray(values) || values.length > 24 ||
      values.some(s => typeof s !== 'string' || !s.trim() || s.trim().length > 260))
    throw problem(422, '每节最多 24 项，每项填写 1–260 字。');
  return values.map(s => s.trim());
}

export function replaceSpecLines(p, section, values) {
  const field = fields[section];
  if (!Object.hasOwn(fields, section)) throw problem(400, '请选择有效的规格分类。');
  const before = p.spec[field] || [];
  const next = textList(values);
  const removed = before.filter(line => !next.includes(line));
  const added = localSceneContract(next.filter(line => !before.includes(line)), p.spec.assets);
  const retained = text => !removed.some(line => line === text || line.includes(text));
  const previous = normalizeSceneContract(p.spec, p.spec.assets);
  const merge = (items, extra, key) => [...new Map([...items, ...extra].map(item => [key(item), item])).values()];
  const requirements = {};
  for (const name of ['required', 'flexible'])
    requirements[name] = merge(previous.sceneRequirements[name].filter(r => retained(r.text)), added.sceneRequirements[name], r => r.text);
  Object.assign(p.spec, normalizeSceneContract({sceneRequirements:requirements, spatial:{
    ...previous.spatial, phases:merge(previous.spatial.phases, added.spatial.phases, r => r.id), floors:previous.spatial.floors,
    rules:merge(previous.spatial.rules.filter(r => !r.source || retained(r.source)), added.spatial.rules, JSON.stringify)
  }}, p.spec.assets));
  p.spec[field] = next;
  if (section === 'layout' || section === 'acceptance') {
    const reset = section === 'layout' ? 'layoutNotes' : 'acceptance';
    const sceneItems = (p.spec.sceneItems || []).map(item => {
      const scoped = { ...item };
      delete scoped[reset];
      return scoped;
    });
    p.spec.sceneItems = sceneItemsFor({ ...p.spec, sceneItems });
  }
  p.spec.revision++;
}

function revisedAssets(spec, values) {
  if (!Array.isArray(values) || values.some(row => !row || typeof row !== 'object' || Array.isArray(row)))
    throw problem(422, '资产清单需要有效的模型条目。');
  const previous = new Map(spec.assets.map(a => [a.id, a]));
  const retained = new Set();
  const assets = values.map(row => {
    if (Object.keys(row).some(k => !['id','name','kind','parts','instances','reusePolicy','description','targetDimensions'].includes(k)))
      throw problem(422, '资产中有不支持的修改字段。');
    const id = row.id || 'asset-' + newId().slice(0, 12);
    const old = previous.get(id);
    if (old) retained.add(id);
    const entry = { ...old, ...row, id };
    if (row.description !== undefined && row.description !== old?.description) delete entry.requirements;
    if (row.reusePolicy !== undefined && !['auto', 'new'].includes(row.reusePolicy))
      throw problem(422, '复用方式无效。');
    return entry;
  });
  const overlapPairs = (spec.overlapPairs || []).filter(pair => pair.every(id => retained.has(id)));
  // Keep individually authored requirements when recalculating counts/slot IDs.
  const sceneItems = (spec.sceneItems || []).filter(item => retained.has(item.assetKey)).map(item => ({
    assetKey: item.assetKey, layoutNotes: item.layoutNotes,
    acceptance: item.acceptance.filter(line => !/在场景中有 \d+ 个实例，均已绑定选定模型。$/.test(line)),
  }));
  const references = new Set(assets.flatMap(a => [...(a.instances === 1 ? [a.id] : []),
    ...Array.from({length:a.instances}, (_,i) => a.id + '--' + (i+1))]));
  const rules = (spec.spatial?.rules || []).filter(rule =>
    [rule.objectId,rule.targetId,rule.fromId,rule.toId].filter(Boolean).every(id => references.has(id)));
  const floorByObjectId = Object.fromEntries(Object.entries(spec.spatial?.floorByObjectId || {}).filter(([id]) => references.has(id)));
  return validateSpec({ ...spec, assets, sceneItems, overlapPairs, spatial:{...spec.spatial,rules,floorByObjectId} });
}

export function setInstances(p, assetId, quantity) {
  const values = p.spec.assets.map(a => ({ id: a.id, instances: a.id === assetId ? quantity : a.instances }));
  const updated = revisedAssets(p.spec, values);
  for (const a of updated.assets) {
    const previous = p.spec.assets.find(old => old.id === a.id);
    a.match = previous.match;
    if (previous.conceptViews) a.conceptViews = previous.conceptViews;
  }
  Object.assign(p.spec, { assets: updated.assets, sceneItems: updated.sceneItems, spatial: updated.spatial });
  p.spec.revision++;
}

function appearance(asset) {
  const { name, kind, parts, description, requirements, reusePolicy } = asset;
  return JSON.stringify([name, kind, parts, description, requirements, reusePolicy]);
}

export class ProjectWorkbench {
  constructor(harness) {
    this.harness = harness;
    this.planning = new Map();
  }

  plan(id) {
    const pending = this.planning.get(id);
    if (pending) return pending;
    const job = this.prepare(id).finally(() => this.planning.delete(id));
    this.planning.set(id, job);
    return job;
  }

  async prepare(id) {
    const { repo, env, search, integration } = this.harness;
    const project = repo.get(id);
    if (project.plannedAt) return project;
    if (project.status !== 'draft') throw problem(409, '项目已进入制作流程。');
    if (project.mode === 'connected' && !integration.model)
      throw problem(409, '请在「服务连接 → 模型设置」为「需求解析与项目规划」配置模型网关。');
    let spec;
    try {
      spec = await parseSpec(project.brief, project.mode, env);
    } catch (error) {
      if (project.mode !== 'local' || error.code !== 'BRIEF_NEEDS_DETAIL') throw error;
      spec = { revision: 1, summary: project.brief, assets: [], acceptance: [], overlapPairs: [],
        assumptions: ['请补充需要制作的模型。'] };
    }
    if (project.mode === 'local') spec = offlineSpec(project.brief, spec);
    for (const a of spec.assets) a.match = await matchAsset(a, project, search, env);
    return repo.change(id, p => {
      if (p.plannedAt) return;
      if (p.status !== 'draft') throw problem(409, '项目已开始制作，请读取当前版本。');
      p.spec = spec;
      const notes = (p.sceneFeedback || []).filter(row => row.target === 'initial');
      if (notes.length) p.spec.sceneNotes = initialNotes(p, notes);
      p.plannedAt = now();
      conversationFor(p).push(conversationMessage('assistant',
        spec.assets.length ? '已整理玩法规则、资产清单、场景要求和验收标准，并检索了 ' + spec.assets.length + ' 款模型。你可以继续补充需求，或确认规格后开始制作。' : '已建立可编辑的项目规格。本地解析未识别到明确的道具，请先在资产清单中添加需要制作的模型。'));
      log(p, 'plan', '初版规格和资产复用判断已保存，等待开始制作。');
    });
  }

  async edit(id, { section, values, version }) {
    const { repo, search, env } = this.harness;
    const p = repo.get(id);
    assertEditable(p, version);
    if (section === 'scene-contract') return repo.change(id, current => {
      assertEditable(current, version);
      if (!values?.sceneRequirements || !values?.spatial) throw problem(422, '需要提供需求约束和空间规则。');
      Object.assign(current.spec, normalizeSceneContract(values,current.spec.assets));
      current.spec.revision++;
      log(current, 'spec', '已更新场景硬性要求、可选项与检查条件。');
    });
    if (section !== 'assets') return repo.change(id, current => {
      assertEditable(current, version);
      replaceSpecLines(current, section, values);
      log(current, 'spec', '已修改项目规格。', undefined, { section, revision: current.spec.revision });
    });
    const revised = revisedAssets(p.spec, values);
    for (const a of revised.assets) {
      const old = p.spec.assets.find(asset => asset.id === a.id);
      a.match = old?.match && appearance(old) === appearance(a)
        ? old.match : await matchAsset(a, p, search, env);
    }
    return repo.change(id, current => {
      assertEditable(current, version);
      for (const asset of revised.assets) {
        const previous = current.spec.assets.find(old => old.id === asset.id);
        if (previous?.conceptViews && appearance(previous) === appearance(asset))
          asset.conceptViews = previous.conceptViews;
      }
      for (const view of current.tasks.filter(job => job.viewAngle && !['skipped', 'done'].includes(job.status))) {
        const asset = revised.assets.find(row => row.id === view.assetKey);
        if (!asset?.conceptViews || asset.match?.status === 'reuse') {
          view.status = 'skipped';
          view.finishedAt = now();
        }
      }
      Object.assign(current.spec, {
        assets: revised.assets, sceneItems: revised.sceneItems, spatial: revised.spatial, overlapPairs: revised.overlapPairs,
        revision: version + 1,
      });
      log(current, 'spec', '资产清单和对应的实例已更新。');
    });
  }
}
