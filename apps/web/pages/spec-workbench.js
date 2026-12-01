import { api, html, id, notice } from '../ui.js';
import { isSceneAsset } from '../../../shared/scene-kind.js';
import { sceneBreakdownPanel, editSceneBreakdown } from './scene-breakdown.js';

// Original line icons from the project's supplied workbench prototype.
const paths = {
  folder: '<path d="M3 7V5h6l2 2h10v12H3z"/>',
  rules: '<circle cx="5" cy="6" r="2"/><circle cx="19" cy="18" r="2"/><path d="M7 6h7a3 3 0 0 1 0 6h-4a3 3 0 0 0 0 6h7"/>',
  assets: '<path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10"/>',
  layout: '<path d="m2 8 10-5 10 5-10 5zM2 12l10 5 10-5M2 16l10 5 10-5"/>',
  acceptance: '<rect x="4" y="4" width="16" height="17" rx="2"/><path d="m7 10 1 1 2-3m2 2h5m-10 6 1 1 2-3m2 2h5"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>', back: '<path d="m14 6-6 6 6 6"/>',
  doc: '<path d="M5 3h9l5 5v13H5zM14 3v6h5M8 13h8m-8 4h6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v1"/>',
  edit: '<path d="m14 5 5 5m-13 9 4-1L21 7l-4-4L6 14z"/>',
  user: '<circle cx="12" cy="8" r="3"/><path d="M5 20a7 7 0 0 1 14 0"/>',
  chat: '<path d="M4 4h16v12H9l-5 4z"/>',
  send: '<path d="M12 20V4m-6 6 6-6 6 6"/>',
};
export function workbenchIcon(name) {
  return '<svg class="specw-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (paths[name] || '') + '</svg>';
}

const sections = {
  rules: { title: '玩法规则', key: 'rules', description: '核对玩家的操作顺序和每一步的反馈。', heading: '玩家操作与预期结果', item: '玩法规则' },
  assets: { title: '资产清单', key: 'assets', description: '把场景需要的角色、设备和道具列成独立资产，核对数量及模型结构要求。', heading: '需要的场景模型', item: '模型' },
  layout: { title: '场景要求', key: 'sceneNotes', description: '核对物件怎么摆放，以及玩家从镜头里能看到什么。', heading: '摆放与镜头要求', item: '场景要求' },
  acceptance: { title: '验收标准', key: 'acceptance', description: '核对模型、场景和玩法需要达到的交付条件。', heading: '交付核对清单', item: '验收条件' },
};
const draftStore = new Map();
export function pendingSpecTab(projectId) {
  return Object.keys(sections).find(tab => draftStore.has(projectId + '/' + tab)) || null;
}
const slug = (p, tab) => '#/p/' + id(p.id) + '/' + tab;
const projectPath = p => '/api/projects/' + id(p.id);
const cnParts = { body: '主体', door: '门板', drawer: '抽屉', lid: '盖子', wheel: '车轮' };
const partName = (part, a) => part === 'door' && a.kind === 'oven' ? '炉门' : cnParts[part] || part;
const partKeys = new Map([...Object.entries(cnParts).map(([key, name]) => [name, key]), ['炉门', 'door']]);
const kindNames = { environment: '场景环境', prop: '其他道具', counter: '柜台 / 工作台', oven: '烤箱', shelf: '货架 / 展示架', coffee: '咖啡机', apple: '苹果', table: '餐桌', fridge: '冰箱', chair: '椅子', plant: '盆栽' };
const versionMark = spec => '<span class="specw-version">v' + html(spec.revision || 1) + '</span>';
const sectionHead = (text, meta = '') => '<div class="specw-section-head"><h2>' + html(text) + '</h2><span>' + html(meta) + '</span></div>';
const empty = text => '<p class="specw-empty">' + html(text) + '</p>';
const vals = (p, tab) => p.spec?.[sections[tab].key] || [];

function overview(p) {
  const spec = p.spec;
  const cards = Object.entries(sections).map(([key, section]) => {
    const values = vals(p, key);
    const text = key === 'assets' ? values.map(a => a.name + ' × ' + a.instances).join('、') : values.join('；');
    return '<a class="specw-card" href="' + slug(p, key) + '"><span class="specw-card-top"><span class="specw-tile specw-' + key + '">' + workbenchIcon(key) + '</span>' + workbenchIcon('chevron') + '</span><h3>' + section.title + '</h3><p>' + html(text || '尚未填写，可打开后补充。') + '</p></a>';
  });
  return '<div class="specw-context">' + workbenchIcon('folder') + html(p.title) + '<span>/</span>项目规格</div>' +
    '<div class="specw-title"><h1>项目规格</h1>' + versionMark(spec) + '</div>' +
    '<p class="specw-sub">' + (p.status === 'draft' ? '第一轮对话已整理为规格草稿，供你核对。' : '查看本次制作采用的项目规格。') + '</p>' +
    '<section class="specw-summary"><span class="specw-summary-icon">' + workbenchIcon('doc') + '</span><div><h2>' + html(p.title) + '</h2><p>' + html(spec.summary || p.brief) + '</p></div></section>' +
    sectionHead('规格内容', '选择一项查看详情') + '<div class="specw-cards">' + cards.join('') + '</div>' +
    (p.status === 'draft' ? '<p class="specw-footnote">' + workbenchIcon('info') + '确认规格后，点击「开始制作」安排模型制作和地编。</p>' : '');
}

function sourceEvidence(p, tab) {
  const clues = {
    rules: /玩家|点击|拖动|放入|取出|交付|完成|触发|得分|合成|操作/,
    layout: /摆放|放左|放右|镜头|通道|靠墙|左侧|右侧|前排|后排|光照|灯光|位置/,
    acceptance: /需|须|应|可独立|单独|验收|确认|通过|保持|能看清/,
  };
  const clauses = (p.brief || '').match(/[^。！？\n]+[。！？]?/gu) || [];
  const names = (p.spec.assets || []).map(a => a.name);
  const subset = clauses.filter(line => tab === 'assets' ? names.some(name => line.includes(name)) : clues[tab]?.test(line));
  const excerpt = subset.slice(0, 2).join(' ').trim();
  if (!excerpt) return '';
  return '<details class="specw-evidence"><summary>对应的需求原文</summary><p>' + html(excerpt) + '</p></details>';
}

function notesTable(p, tab) {
  const list = vals(p, tab);
  if (!list.length) return empty('还没有' + sections[tab].item + '。' + (p.status === 'draft' ? '可使用「编辑规格」补充。' : ''));
  const headers = { rules: ['环节', '操作与反馈'], layout: ['类别', '要求'], acceptance: ['核对项', '交付条件'] }[tab];
  return '<div class="specw-table-wrap"><table><thead><tr>' + headers.map(h => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' + list.map((line, i) => {
    let label = '步骤 ' + (i + 1);
    if (tab === 'layout') label = /镜头|视角|俯视|相机/.test(line) ? '目标镜头' : /光源|光照|灯光/.test(line) ? '灯光' : '物件与布局';
    if (tab === 'acceptance') label = '条件 ' + (i + 1);
    return '<tr><th scope="row">' + label + '</th><td>' + html(line) + '</td></tr>';
  }).join('') + '</tbody></table></div>';
}

function sceneContract(p) {
  const r = p.spec.sceneRequirements;
  if (!r) return '';
  return [['必须满足', r.required], ['地编可决定', r.flexible]].map(([label, rows]) =>
    rows?.length ? sectionHead(label) + '<ul>' + rows.map(row => '<li>' +
      html((p.spec.spatial?.phases?.find(phase => phase.id === row.phase)?.name || row.phase || '') +
        (row.phase ? ' · ' : '') + row.text) + '</li>').join('') + '</ul>' : '').join('');
}

function layoutDiagram(p) {
  const groups = [[], []];
  const clauses = vals(p, 'layout').join('。').split(/[。；;，,\n]/);
  for (const asset of p.spec.assets) {
    const positions = new Set();
    for (const clause of clauses) {
      if (!clause.includes(asset.name) || /不要|禁止|不能|不得/.test(clause) ||
          p.spec.assets.some(other => other.id !== asset.id && clause.includes(other.name))) continue;
      if (/左边|左侧|左方|靠左|放左|在左/.test(clause)) positions.add(0);
      if (/右边|右侧|右方|靠右|放右|在右/.test(clause)) positions.add(1);
    }
    if (positions.size === 1) groups[[...positions][0]].push(asset.name);
  }
  if (!groups.some(g => g.length)) return '';
  return sectionHead('空间关系', '需求示意') + '<div class="specw-map">' + groups.map((names, i) => '<div>' + (names.length ? '<span>' + (i ? '右侧' : '左侧') + ' · ' + html(names.join('、')) + '</span>' : '') + '</div>').join('') + '</div>';
}

function assetDetail(p) {
  const rows = vals(p, 'assets');
  if (!rows.length) return sectionHead(sections.assets.heading, '0 类') + empty(p.status === 'draft'
    ? '请打开「编辑规格」，添加要放入场景的第一款模型。' : '当前规格尚无模型条目。');
  const decisions = { review: '待你确认', reuse: '复用模型', new: '新做模型' };
  const table = '<div class="specw-table-wrap"><table class="specw-assets-table"><thead><tr><th>模型</th><th>数量</th><th>制作要求与部件</th><th>制作来源</th></tr></thead><tbody>' +
    rows.map(a => '<tr><th scope="row">' + html(a.name) + '</th><td>' + html(a.instances) + '</td><td>' +
      (a.description && a.description !== a.name ? '<div>' + html(a.description) + '</div>' : '') +
      '<small>' + html((a.parts || []).map(part => partName(part, a)).join('、')) + '</small></td><td>' +
      '<span class="specw-match specw-match-' + (Object.hasOwn(decisions, a.match?.status) ? a.match.status : 'pending') + '">' +
      html(decisions[a.match?.status] || '待检索') + '</span>' +
      (a.match?.status === 'reuse' ? '<small>' + html(a.match.name || a.name) + ' · v' + html(a.match.version) + '</small>' : '') +
      '</td></tr>').join('') + '</tbody></table></div>';
  const reviews = rows.filter(a => a.match?.status === 'review');
  const choices = reviews.map(a => '<div class="specw-choice"><h3>' + html(a.name) + '</h3><p>' + html(a.match.reason || '请核对候选模型的用途、外观和需要独立控制的部件。') + '</p>' +
    (a.match.candidates || []).map(c => '<div class="specw-candidate"><div><strong>' + html(c.name) + ' · v' + html(c.version) + '</strong><small>' + html([c.description, ...(c.unknown || [])].filter(Boolean).join(' · ')) + '</small></div>' +
      '<button type="button" class="specw-button" data-spec-match="' + html(a.id) + '" data-candidate="' + html(c.id) + '" data-version="' + html(c.version) + '">复用此版</button></div>').join('') +
    '<button type="button" class="specw-text-button" data-spec-new="' + html(a.id) + '">这款重新制作</button></div>').join('');
  return sectionHead(sections.assets.heading, rows.length + ' 类') + table + (choices ? sectionHead('待确认的复用模型', reviews.length + ' 款') + choices : '');
}

function detail(p, tab) {
  const meta = sections[tab], spec = p.spec;
  const scenes = tab === 'layout' ? (spec.assets || []).filter(isSceneAsset) : [];
  return '<div class="specw-context"><a href="' + slug(p, 'overview') + '">' + workbenchIcon('back') + '项目规格</a><span>/</span>' + meta.title + '</div>' +
    '<div class="specw-title"><h1>' + meta.title + '</h1>' + versionMark(spec) + (p.status === 'draft' ?
      '<button class="specw-button specw-edit" data-spec-edit type="button">' + workbenchIcon('edit') + '编辑规格</button>' : '') + '</div>' +
    '<p class="specw-sub">' + meta.description + '</p><section class="specw-panel" data-spec-panel>' +
    (tab === 'assets' ? assetDetail(p) : (tab === 'layout' ? sceneContract(p) + layoutDiagram(p) : '') + sectionHead(meta.heading, vals(p, tab).length + ' 项') + notesTable(p, tab)) +
    sourceEvidence(p, tab) + '</section>' +
    (scenes.length ? '<div class="model-workspace">' + scenes.map(scene => sceneBreakdownPanel(p, scene)).join('') + '</div>' : '') +
    '<p data-spec-error class="specw-error" role="alert" hidden></p>';
}

export function specHTML(p, tab = 'overview') {
  const ready = Boolean(p.plannedAt || p.spec?.revision);
  const parseTask = p.tasks?.find(task => task.key === 'parse');
  const view = ready ? (sections[tab] ? detail(p, tab) : overview(p)) :
    '<div class="specw-title"><h1>项目规格</h1></div><section class="specw-panel">' +
    (p.status === 'draft' ? '<p>点击右上角「生成项目规格」，整理玩法、资产清单、场景要求和验收标准。</p>' :
      '<p>' + html(parseTask?.error || '制作规划正在解析需求。') + '</p>') +
    '</section><p data-spec-error class="specw-error" role="alert" hidden></p>';
  return '<section id="spec-workbench">' + view + '</section>';
}

function editSeed(p, tab) {
  const values = vals(p, tab);
  return { version: p.spec.revision, values: tab === 'assets' ? values.map(a => ({
    id: a.id, name: a.name, kind: a.kind, instances: a.instances, description: a.description,
    parts: (a.parts || []).map(part => partName(part, a)).join('、'), reusePolicy: a.reusePolicy || 'auto',
  })) : [...values] };
}
const newAsset = () => ({ name: '', kind: 'prop', instances: 1, description: '', parts: '主体', reusePolicy: 'auto' });
function editorHTML(tab, draft) {
  const meta = sections[tab], isAsset = tab === 'assets';
  const rows = draft.values.map((value, i) => {
    const remove = '<button type="button" class="specw-remove" aria-label="移除第 ' + (i + 1) + ' 项" data-spec-remove="' + i + '">移除</button>';
    if (!isAsset) return '<div class="specw-line-editor" data-spec-row><label><span>' + meta.item + ' ' + (i + 1) + '</span>' +
      '<textarea rows="2" maxlength="260" required data-field="line">' + html(value) + '</textarea></label>' + remove + '</div>';
    const kinds = Object.hasOwn(kindNames, value.kind) ? kindNames : { ...kindNames, [value.kind]: value.kind };
    return '<fieldset class="specw-asset-editor" data-spec-row><legend>' + html(value.name || '新增模型') + '</legend><div class="specw-editor-grid">' +
      '<label>模型名称<input data-field="name" value="' + html(value.name) + '" required maxlength="80"></label>' +
      '<label>模型类别<select data-field="kind">' + Object.entries(kinds).map(([key, text]) => '<option value="' + html(key) + '"' +
        (value.kind === key ? ' selected' : '') + '>' + html(text) + '</option>').join('') + '</select></label>' +
      '<label>实例数量<input data-field="instances" type="number" value="' + html(value.instances) + '" min="1" max="12" required></label>' +
      '<label>部件名称<input data-field="parts" value="' + html(value.parts) + '" placeholder="多个部件用顿号分隔"></label>' +
      '<label class="specw-wide">用途与制作要求<textarea data-field="description" rows="2" maxlength="1000">' + html(value.description) + '</textarea></label>' +
      '<label>制作方式<select data-field="reusePolicy"><option value="auto">检索可复用模型</option><option value="new"' + (value.reusePolicy === 'new' ? ' selected' : '') + '>直接新做</option></select></label></div>' + remove + '</fieldset>';
  }).join('');
  return '<form data-spec-form>' + sectionHead('编辑' + meta.title, '草稿 v' + draft.version) + rows +
    '<button type="button" class="specw-text-button" data-spec-add>添加' + meta.item + '</button>' +
    '<div class="specw-edit-actions"><button type="button" class="specw-button" data-spec-cancel>取消</button><button type="submit" class="specw-button specw-primary">保存规格</button></div></form>';
}

export function wireSpec(p, tab, refresh) {
  const root = document.querySelector('#spec-workbench');
  if (!root) return { dirty: () => false, destroy() {} };
  const key = p.id + '/' + tab;
  let editing = p.status === 'draft' ? draftStore.get(key) : null;
  let saving = false, active = true;
  const panel = root.querySelector('[data-spec-panel]');
  const baseHTML = panel?.innerHTML;
  function snapshot() {
    if (!editing || !panel) return;
    const rows = [...panel.querySelectorAll('[data-spec-row]')];
    editing.values = rows.map((row, i) => {
      if (tab !== 'assets') return row.querySelector('textarea').value;
      const asset = { ...editing.values[i] };
      for (const field of row.querySelectorAll('[data-field]')) {
        asset[field.dataset.field] = field.dataset.field === 'instances' ? field.valueAsNumber : field.value;
      }
      return asset;
    });
    draftStore.set(key, editing);
  }
  function showEditor() {
    if (!panel || !editing) return;
    panel.innerHTML = editorHTML(tab, editing);
    root.querySelector('[data-spec-edit]').hidden = true;
  }
  function error(message, conflict = false) {
    const box = root.querySelector('[data-spec-error]');
    if (!box) return;
    box.textContent = message;
    box.hidden = !message;
    if (conflict) {
      const reload = document.createElement('button');
      reload.type = 'button';
      reload.className = 'specw-text-button';
      reload.dataset.specReload = '';
      reload.textContent = '放弃本次编辑并载入最新规格';
      box.append(' ', reload);
    }
  }
  async function send(button, endpoint, method, body) {
    if (saving) return;
    saving = true;
    button.disabled = true;
    const controls = button.form ? [...button.form.elements] : [];
    controls.forEach(field => { field.disabled = true; });
    error('');
    try {
      const result = await api(projectPath(p) + endpoint, method, body);
      if (endpoint === '/spec') { draftStore.delete(key); editing = null; }
      if (active) await refresh(result);
    } catch (err) {
      if (active) {
        error(err.message, endpoint === '/spec' && err.status === 409);
        button.disabled = false;
        controls.forEach(field => { field.disabled = false; });
      } else notice(err.message, true);
    } finally { saving = false; }
  }
  function click(event) {
    const button = event.target.closest('button');
    if (!button || saving) return;
    if (button.matches('[data-edit-scene-breakdown]')) {
      const assetKey = button.closest('[data-scene-breakdown]').dataset.sceneBreakdown;
      const scene = p.spec.assets.find(a => a.id === assetKey && isSceneAsset(a));
      if (scene) editSceneBreakdown(p, scene, refresh);
      return;
    }
    if (button.matches('[data-spec-reload]')) {
      // Fetch first so a network failure preserves the draft the user can still copy or retry.
      return api(projectPath(p)).then(current => {
        if (!active) return;
        draftStore.delete(key);
        editing = null;
        return refresh(current);
      }).catch(err => error(err.message, true));
    }
    if (button.matches('[data-spec-match]')) return send(button, '/matches', 'POST', {
      assetKey: button.dataset.specMatch, assetId: button.dataset.candidate, version: Number(button.dataset.version),
    });
    if (button.matches('[data-spec-new]')) return send(button, '/matches', 'POST', { assetKey: button.dataset.specNew, newModel: true });
    if (button.matches('[data-spec-edit]')) {
      editing = editSeed(p, tab);
      draftStore.set(key, editing);
      error('');
      showEditor();
      panel.querySelector('input,textarea,button')?.focus();
    } else if (button.matches('[data-spec-cancel]')) {
      editing = null;
      draftStore.delete(key);
      error('');
      panel.innerHTML = baseHTML;
      root.querySelector('[data-spec-edit]').hidden = false;
    } else if (button.matches('[data-spec-add],[data-spec-remove]')) {
      snapshot();
      const isAdd = button.matches('[data-spec-add]');
      if (isAdd) {
        if (editing.values.length >= 24) return error('每部分最多容纳 24 项。');
        editing.values.push(tab === 'assets' ? newAsset() : '');
      } else editing.values.splice(Number(button.dataset.specRemove), 1);
      showEditor();
      if (isAdd) [...panel.querySelectorAll('[data-spec-row]')].at(-1)?.querySelector('input,textarea')?.focus();
    }
  }
  function submit(event) {
    if (!event.target.matches('[data-spec-form]')) return;
    event.preventDefault();
    snapshot();
    if (tab === 'assets' && !editing.values.length) return error('请至少填写一种模型。');
    const values = tab === 'assets' ? editing.values.map(a => ({
      ...a, parts: a.parts.split(/[、，,\n]/).map(s => s.trim()).filter(Boolean).map(name => partKeys.get(name) || name),
    })) : editing.values.map(line => line.trim()).filter(Boolean);
    send(event.submitter || event.target.querySelector('[type="submit"]'), '/spec', 'PATCH', {
      version: editing.version, section: tab, values,
    });
  }
  function change(event) {
    if (!event.target.matches('[data-scene-version]')) return;
    const section = event.target.closest('[data-scene-breakdown]');
    const scene = p.spec.assets.find(a => a.id === section.dataset.sceneBreakdown && isSceneAsset(a));
    if (scene) section.outerHTML = sceneBreakdownPanel(p, scene, event.target.value);
  }
  if (editing) showEditor();
  root.addEventListener('click', click);
  root.addEventListener('submit', submit);
  root.addEventListener('input', snapshot);
  root.addEventListener('change', change);
  return {
    dirty: () => Boolean(editing) || saving,
    destroy() {
      if (editing) snapshot();
      active = false;
      root.removeEventListener('click', click);
      root.removeEventListener('submit', submit);
      root.removeEventListener('input', snapshot);
      root.removeEventListener('change', change);
    },
  };
}
