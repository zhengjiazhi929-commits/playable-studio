import { $, api, at, checkConnections, closeDialog, editorConnection, errorBox, html, id, notice, readFile, showDialog, url } from '../ui.js';
import { icon as studioIcon } from '../icons.js';
import { editFloorDialog, floorReview } from './scene-floors.js';
import { sceneViewport } from './scene-view.js';

const apiRoot = p => '/api/projects/' + id(p.id);
const engineName = p => p.engine === 'unity' ? 'Unity' : 'Cocos Creator';
const latestDraft = p => p.sceneDrafts?.at(-1);
const previewDraft = p => p.scene ? null : latestDraft(p);
const objectsOf = p => p.scene?.objects || [];
const finished = p => ['review', 'complete'].includes(p.status);
const currentWitness = p => p.witness && p.scene && p.witness.version === p.scene.version && url(p.witness.url) ? p.witness : null;
const editorStatus = (p, services) => editorConnection(services, p.engine || 'cocos');
const managed = (p, services) => p.engineManaged ??
  (p.mode === 'connected' && !p.scene && editorStatus(p, services).explicit);
const imageSources = { engine: '引擎目标镜头', webgl: '工作台镜头截图', upload: '人工上传截图', 'local-layout': '工作台灰盒布局图' };
const feedbackStates = { queued: '待处理', applied: '已调整', included: '已记入初版布局', manual: '待手调', failed: '调整失败' };
const states = { queued: '待开始', waiting: '等待上游', running: '进行中', done: '已完成', skipped: '已跳过', blocked: '待处理', failed: '失败' };
const sourceLabel = witness => imageSources[witness?.source] || '场景截图';
const link = (file, label) => url(file) ? `<a href="${html(url(file))}" target="_blank" rel="noopener">${html(label)}</a>` : '';
const button = (action, label, primary = false, attrs = '') => `<button type="button" class="scw-btn${primary ? ' scw-primary' : ''}" data-scw-act="${action}" ${attrs}>${label}</button>`;

const sharedIcons = { cube: 'cube', layers: 'scene', message: 'chat' };
const icons = {
  camera: '<path d="M3 7h4l2-3h6l2 3h4v13H3z"/><circle cx="12" cy="13" r="3.5"/>',
  eye: '<path d="M2 12s4-6.5 10-6.5S22 12 22 12s-4 6.5-10 6.5S2 12 2 12Z"/><circle cx="12" cy="12" r="2.5"/>',
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4m-5 0h10"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 6v6l4 2"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="m7.5 12 3 3 6-6"/>',
  pause: '<path d="M8 5v14m8-14v14"/>',
  pin: '<path d="M19 9c0 5-7 12-7 12S5 14 5 9a7 7 0 1 1 14 0Z"/><circle cx="12" cy="9" r="2"/>',
};
const icon = key => sharedIcons[key] ? studioIcon(sharedIcons[key]) : `<svg class="scw-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[key]}</svg>`;

function stage(p) {
  if (p.sceneControl?.state === 'pausing') return ['等待暂停', 'amber'];
  if (p.sceneControl?.paused) return ['地编已暂停', 'amber'];
  if (p.status === 'complete') return ['已通过美术验收', 'green'];
  if (p.status === 'review') return ['待美术验收', 'amber'];
  if (previewDraft(p)) return ['布局草稿', 'blue'];
  if (p.status === 'draft') return ['未开始', 'neutral'];
  if (p.sceneProgress?.stage === 'failed' || p.status === 'attention') return ['待处理', 'amber'];
  return ['地编进行中', 'blue'];
}
function progress(p) {
  const objects = objectsOf(p), assets = p.spec?.assets || [], bound = objects.filter(o => o.modelUrl).length;
  const task = key => (p.tasks || []).find(t => t.key === key);
  const error = (p.tasks || []).find(t => t.role === 'scene' && ['failed', 'blocked'].includes(t.status));
  const archived = p.status === 'complete';
  const check = [...(p.artifacts || [])].reverse().find(a => a.kind === 'scene-check' && !a.superseded);
  const witness = currentWitness(p), draft = previewDraft(p);
  const dependencies = assets.filter(a => !objects.some(o => o.assetKey === a.id && o.modelUrl)).map(a => a.name);
  const steps = [
    ['场景布局', p.scene || draft ? 'done' : task('layout')?.status, draft ? '草稿 v' + draft.version : ''],
    ['目标镜头', witness?.source === 'engine' || draft ? 'done' : null, witness?.source === 'engine' ? '已取回' : draft ? '草稿镜头' : p.scene?.camera ? '已设置' : '待设置'],
    ['替换占位模型', objects.length && bound === objects.length ? 'done' : bound ? 'running' : null,
      objects.length ? bound + ' / ' + objects.length : draft ? '待正式绑定' : '等待模型'],
    ['核对场景资产', task('check')?.status],
  ];
  const requirements = (p.spec?.sceneItems || []).flatMap(item => item.acceptance || []);
  const direction = [...new Set((p.spec?.sceneNotes?.length ? p.spec.sceneNotes : requirements)
    .map(note => String(note).trim().replace(/[。；;]+$/, '')).filter(Boolean))].slice(0, 2);
  return `<aside class="scw-progress"><h3>${finished(p) ? '程序已核对' : '当前进度'}</h3>
    ${finished(p) ? `<ul class="scw-checks"><li>${icon('check')}正式模型已绑定 ${bound} / ${objects.length}</li><li>${icon('check')}实例与选用版本已核对</li><li>${icon(witness ? 'check' : 'camera')}${witness ? html(sourceLabel(witness)) + '已保存' : '待保存验收截图'}</li></ul>${check ? link(check.url, '查看核对记录') : ''}` :
    `<ul class="scw-steps">${steps.map(([name, status, label]) => `<li><i class="scw-dot ${html(status)}"></i><span>${name}</span><small>${html(label || states[status] || '待开始')}</small></li>`).join('')}</ul>`}
    <div class="scw-aside-note"><h3>${archived ? '验收凭证' : finished(p) ? '请美术确认' : '当前依赖'}</h3>
    ${archived && witness ? `<p>场景 v${html(p.reviewedVersion)} 的截图与场景快照已归档。</p>${link(witness.url, '查看验收截图')}` :
    finished(p) ? `<p>${html(direction.length ? direction.join('。') + '。' : '从玩家主镜头检查模型外观、遮挡和交互位置。')}</p>` :
    `<p>${html(error?.error || (p.sceneControl?.paused ? '交回手调现场后，地编继续执行待办任务。' : dependencies.length ? dependencies.join('、') + ' 等待正式模型绑定。' : p.status === 'draft' ? '启动生产后，地编会根据项目规格搭建占位场景。' : p.sceneProgress?.label || '等待项目规格和场景布局。'))}</p>
      ${error ? button('retry', '重试地编任务', false, 'data-task="' + html(error.key) + '"') : ''}`}
    </div></aside>`;
}
function inspection(p) {
  const report = p.sceneInspection;
  if (!report) return '';
  const labels = new Map(objectsOf(p).map(o => [o.id, o.name]));
  const phases = new Map((p.spec.spatial?.phases || []).map(row => [row.id,row.name || row.id]));
  const entries = (title, rows) => rows?.length ? `<details open><summary>${html(title)} · ${rows.length}</summary><ul>${rows.map(item => {
    const names = (item.objectIds || []).map(id => labels.get(id) || id);
    const context = [phases.get(item.phase), ...names].filter(Boolean).join(' · ');
    return `<li>${context ? '<strong>' + html(context) + '</strong> · ' : ''}${html(item.message || item.text)}</li>`;
  }).join('')}</ul></details>` : '';
  const pending = report.sceneVersion !== p.scene?.version;
  const status = pending ? '当前版本待复查' : !report.ok ? '需要处理' : report.verified ? '程序检查通过' : '待美术核对';
  return `<section class="scw-card scw-records"><div class="scw-section"><h2>场景检查</h2><small>${report.stage === 'graybox' ? '占位场景' : '正式场景'} v${html(report.sceneVersion)} · ${status}</small></div>
    ${entries('需要修正',report.issues)}${entries('检查条件不足',report.warnings)}${entries('需人工核对的策划要求',report.reviewOnly)}
    ${link(report.url,'查看本轮检查记录')}</section>`;
}
function assetCards(p) {
  const objects = objectsOf(p), assets = p.spec?.assets || [], real = objects.filter(o => o.modelUrl).length;
  return `<section class="scw-card scw-assets"><div class="scw-section"><h2>场景里的资产</h2><small>${objects.length ? real + ' 个正式模型 · ' + (objects.length - real) + ' 个占位' : assets.length + ' 款计划资产'}</small></div>
    ${assets.length ? `<div class="scw-asset-list">${assets.map(a => {
      const slots = objects.filter(o => o.assetKey === a.id), placed = slots.filter(o => o.modelUrl);
      const waiting = slots.length && placed.length < slots.length;
      const desc = !slots.length ? '计划放置 ' + (a.instances || 1) + ' 个' : waiting ? `灰盒占位 · ${a.modelCandidate?.status === 'pending' ? '待模型验收' : '等待正式模型'}` :
        (a.match?.status === 'reuse' ? '复用模型' : '正式模型') + ' · 已放入 ' + placed.length + ' 个';
      return `<button type="button" class="scw-asset ${waiting ? 'scw-waiting' : ''}" data-scw-asset="${html(a.id)}"><span class="scw-asset-icon">${icon(waiting ? 'layers' : 'cube')}</span><span><strong>${html(a.name)}</strong><small>${html(desc)}</small></span></button>`;
    }).join('')}</div>` : '<p>解析需求后会列出需要摆放的资产。</p>'}</section>`;
}
function actions(p, services) {
  const version = p.scene?.version, paused = p.sceneControl?.paused, pending = p.sceneControl?.state === 'pausing';
  const fromEditor = (p.scene || p.pendingSceneEdit) && (managed(p, services) || p.engineReceipt);
  let title, help, controls;
  if (p.status === 'draft') {
    const draft = previewDraft(p);
    title = draft ? '核对布局草稿' : '开始搭建场景';
    help = draft ? '选择布局阶段，核对镜头、动线与物件摆放。' : '可先导入本地布局，查看各阶段的摆放与镜头。';
    controls = (draft ? button('feedback', icon('message') + '反馈给地编') : '<a class="scw-btn" href="#/p/' + id(p.id) + '/overview">查看项目规格</a>') +
      (p.plannedAt ? button('import-draft', draft ? '导入新版布局' : '导入布局草稿', true) : '');
  } else if (paused) {
    title = pending ? '正在等待地编暂停' : '美术接手中';
    help = pending ? '当前批次结束后即可手动调整。' : fromEditor ?
      '在编辑器里保存改动后，交回场景以读取现场和镜头。' : '可在下方调整物件位置，保存后继续地编。';
    controls = pending ? '' : fromEditor ? button('adopt', '交回引擎手调场景并继续', true) : button('resume', '继续地编');
  } else if (p.status === 'complete') {
    title = '此版本已通过美术验收'; help = '已归档场景 v' + p.reviewedVersion + ' 的验收记录。';
    controls = button('feedback', icon('message') + '反馈给地编') + button('versions', '查看验收凭证') + `<a class="scw-btn scw-primary" href="${apiRoot(p)}/export" download>下载美术包</a>`;
  } else {
    const review = p.status === 'review';
    title = review ? '确认这个场景版本' : p.scene ? '现在可以看布局和构图' : '正在准备首版场景';
    help = review ? '通过后，本次截图与场景版本一同归档。' : p.scene ? '选择物件可提出修改意见，也可暂停地编后手调。' : '地编会先搭建占位场景，再放入已确认的模型。';
    controls = (review && managed(p, services) && editorStatus(p, services).configured ? button('adopt-review', icon('monitor') + '采用引擎手调版') : '') +
      button('pause', icon('pause') + (review ? '手动调整' : '暂停地编')) +
      button('feedback', icon(review ? 'message' : 'pin') + (review ? '反馈给地编' : '标记对象提意见')) +
      (review ? button('approve', '验收通过 v' + html(version), true, 'data-review aria-label="确认美术"') : '');
  }
  if (floorReview(p) && !paused) controls += button('floor-edit','更正楼层与行走边界');
  return `<section class="scw-action-bar"><div><h2>${title}</h2><p>${html(help)}</p></div><div class="scw-controls">${controls}</div></section>`;
}
function transformForm(p, services) {
  if (!p.scene || managed(p, services)) return '';
  const objects = objectsOf(p);
  if (!objects.length) return '';
  return `<section class="scw-card scw-adjust"><div class="scw-section"><h2>调整物件位置</h2><small>场景 v${html(p.scene.version)}</small></div>
    <form id="transform"><label class="field">场景物件<select name="object">${objects.map(o => `<option value="${html(o.id)}">${html(o.name)} · ${html(o.id)}</option>`).join('')}</select></label>
    ${[['x', 'X 位置'], ['z', 'Z 位置'], ['rotation', '旋转（度）']].map(([key, name]) => `<label class="field">${name}<input type="number" name="${key}" step="any" required></label>`).join('')}
    <button class="scw-btn" type="submit" disabled>保存位置</button><p class="error-line" role="alert" data-error hidden></p></form></section>`;
}
function feedbackRows(p) {
  if (!p.sceneFeedback?.length) return '';
  return `<section class="scw-card scw-records"><div class="scw-section"><h2>场景反馈</h2><small>${p.sceneFeedback.length} 条</small></div>
    ${[...p.sceneFeedback].reverse().map(row => `<article><div><strong>${html(row.feedback)}</strong><small>${html(row.target === 'initial' ? '首版布局' : '场景 v' + (row.version ?? '—'))} · ${html(feedbackStates[row.status] || row.status)}${row.resultVersion != null ? ' · v' + html(row.resultVersion) : ''}</small>
    ${row.error ? `<p>${html(row.error)}</p>` : ''}</div>${row.status === 'manual' && p.scene ? button('manual', '处理这条意见', false, 'data-row="' + html(row.id) + '"') : ''}</article>`).join('')}</section>`;
}
export function sceneHTML(p, services = {}) {
  const scene = p.scene, draft = previewDraft(p), witness = currentWitness(p), [status, tone] = stage(p);
  const editor = engineName(p), engineLabel = editorStatus(p, services).label;
  const lastSceneEvent = [...(p.events || [])].reverse().find(e => e.kind === 'scene-stage' || e.kind === 'manual' && e.message?.includes('人工摆放'));
  const desc = (p.spec?.assets || []).map(a => a.name).slice(0, 5).join('、');
  return `<div class="scene-workbench" data-project="${html(p.id)}"><div class="scw-breadcrumb"><a href="#/p/${id(p.id)}/overview">项目内容</a><span>›</span>地编<span>›</span>${html(p.title)}</div><header class="scw-heading"><div><div class="scw-heading-line"><h1>场景工作台</h1><span class="scw-status ${tone}">${status}</span></div><p>${html([p.title, desc].filter(Boolean).join(' · '))}</p></div>
    <button type="button" class="scw-engine" data-scw-act="engine" title="查看引擎连接与现场">${icon('monitor')}${editor} · <span data-editor-status>${html(engineLabel)}</span></button></header>
    <section class="scw-card scw-preview"><div class="scw-toolbar"><div class="scw-toggle" aria-label="预览视角">
    <button type="button" data-scw-view="camera" ${scene || draft ? '' : 'disabled'}>${icon('camera')}玩家主镜头</button>
    <button type="button" data-scw-view="free" ${scene || draft ? '' : 'disabled'}>${icon('eye')}自由查看</button></div>
    ${draft ? `<div class="scw-toggle scw-stages" role="group" aria-label="布局阶段">${draft.stages.map(st => `<button type="button" data-scw-stage="${html(st.id)}">${html(st.label)}</button>`).join('')}</div>` : ''}
    <button type="button" class="scw-version" data-scw-act="versions" data-scene-versions>${icon('clock')}${scene ? (finished(p) ? '本次验收版本' : '当前场景版本') + ' v' + html(scene.version) : draft ? '布局草稿 v' + html(draft.version) : '场景版本'}</button></div>
    <div class="scw-visual-row"><div class="scw-frame">${scene || draft ? `<div id="viewport" class="scene-preview"></div>${witness ? `<img class="scw-witness" src="${html(url(witness.url))}" alt="${html(sourceLabel(witness))}，场景 v${html(scene.version)}" hidden>` : ''}
    <span class="scw-frame-label" hidden></span>` : `<div class="scw-empty">${icon('layers')}<strong>${p.status === 'draft' ? '尚未生成场景' : '等待首版场景'}</strong><span>${html(p.sceneProgress?.label || '生成后可在这里查看布局与镜头。')}</span></div>`}</div>${progress(p)}</div>
    <p class="scw-caption">${html(draft ? '本地布局草稿 · ' + draft.stages.map(st => st.label).join(' / ') : lastSceneEvent?.message || p.sceneProgress?.label || (scene ? '查看当前场景的物件摆放与镜头构图。' : '首版灰盒图和后续版本可在「场景版本」中查看。'))}</p></section>
    ${inspection(p)}${assetCards(p)}${actions(p, services)}${feedbackRows(p)}${transformForm(p, services)}</div>`;
}

function fileImage(witness) {
  if (!witness || !url(witness.url)) return '';
  return `<figure class="scw-evidence"><a href="${html(url(witness.url))}" target="_blank" rel="noopener"><img src="${html(url(witness.url))}" alt="${html(sourceLabel(witness))}，场景 v${html(witness.version)}"></a>
    <figcaption>${html(sourceLabel(witness))} · v${html(witness.version)}</figcaption></figure>`;
}
function scopeFields(objects, selected) {
  return `<fieldset class="scw-options"><legend>允许地编调整的内容</legend>
    ${objects.map(o => `<div class="scw-scope-object"><label><input name="editable" value="${html(o.id)}" type="checkbox" ${o.id === selected ? 'checked' : ''}>${html(o.name)} <small>${html(o.id)}</small></label><select data-op-for="${html(o.id)}" aria-label="${html(o.name)}允许的操作"><option value="">从本条反馈识别</option><option value="move">仅移动</option><option value="rotate">仅旋转</option><option value="move,rotate">移动和旋转</option></select></div>`).join('')}
    <label><input name="allowCamera" type="checkbox">玩家镜头</label><label><input name="allowLight" type="checkbox">场景灯光</label></fieldset>`;
}
function scopeFrom(form, objects) {
  const editableIds = [...form.querySelectorAll('[name=editable]:checked')].map(input => input.value);
  const selections = [...form.querySelectorAll('[data-op-for]')].filter(el => editableIds.includes(el.dataset.opFor));
  let operations;
  if (selections.some(el => el.value)) {
    if (!selections.every(el => el.value)) throw new Error('请为每个选中物件指定允许的操作，或全部选择从反馈识别。');
    operations = Object.fromEntries(selections.map(el => [el.dataset.opFor, el.value.split(',')]));
  }
  return { editableIds, operations, lockedIds: objects.filter(o => !editableIds.includes(o.id)).map(o => o.id),
    allowCamera: form.elements.allowCamera.checked, allowLight: form.elements.allowLight.checked };
}
const formError = '<p class="error-line" data-error role="alert" hidden></p>';
async function withButton(btn, fn, form) {
  if (btn.disabled) return;
  btn.disabled = true;
  try { await fn(); } catch (err) { if (form) errorBox(form, err.message); else notice(err.message, true); }
  finally { btn.disabled = false; }
}
function wireForm(form, submit) {
  form.onsubmit = e => {
    e.preventDefault();
    void withButton(form.querySelector('button[type=submit]'), () => submit(form), form);
  };
}
function fieldVector(name, label, values) {
  return `<label class="field">${label}<input name="${name}" value="${html((values || []).join(', '))}" required></label>`;
}
function sceneManualDialog(p, row, save) {
  const allowed = objectsOf(p).filter(o => row.editableIds?.includes(o.id) && !row.lockedIds?.includes(o.id));
  const canChange = allowed.length || row.allowCamera || row.allowLight;
  const coords = ['x','z','rotation'];
  showDialog('处理美术反馈', `<form id="scw-manual" class="form-stack"><p>${html(row.feedback)}</p>
    ${allowed.length ? `<label class="field">调整物件<select name="slot">${allowed.map(o => `<option value="${html(o.id)}">${html(o.name)}</option>`).join('')}</select></label>
    <div class="scw-manual-axes">${coords.map((key, i) => `<label class="field">${['X 位置','Z 位置','旋转（度）'][i]}<input name="${key}" type="number" step="any" required></label>`).join('')}</div>` : ''}
    ${row.allowCamera ? `<fieldset class="scw-options scw-values"><legend>镜头调整</legend>${fieldVector('cameraPos','镜头位置（X, Y, Z）', p.scene.camera?.position)}${fieldVector('cameraTarget','镜头朝向点（X, Y, Z）', p.scene.camera?.target)}<label class="field">视场角<input type="number" name="fov" step="any" value="${html(p.scene.camera?.fov)}" required></label></fieldset>` : ''}
    ${row.allowLight ? `<fieldset class="scw-options scw-values"><legend>灯光调整</legend>${fieldVector('lightEuler','灯光旋转（X, Y, Z）',p.scene.light?.euler)}${fieldVector('lightColor','光源颜色（R, G, B）',p.scene.light?.color)}<label class="field">照度<input type="number" name="illuminance" step="any" value="${html(p.scene.light?.illuminance)}" required></label></fieldset>` : ''}
    ${formError}<div class="scw-controls">${canChange ? '<button class="scw-btn scw-primary" type="submit">保存本条调整</button>' : ''}<button class="scw-btn" type="button" data-keep>确认保留现有摆放</button></div></form>`);
  const form = $('#scw-manual'), fields = form.elements;
  const drafts = new Map();
  if (allowed.length) {
    function select() {
      const o = drafts.get(fields.slot.value) || allowed.find(o => o.id === fields.slot.value);
      for (const k of coords) fields[k].value = o[k] ?? 0;
    }
    fields.slot.onchange = select;
    for (const k of coords) fields[k].oninput = () => {
      drafts.set(fields.slot.value, { id: fields.slot.value, ...Object.fromEntries(coords.map(key => [key, fields[key].valueAsNumber])) });
    };
    select();
  }
  function vec(key) {
    const parts = fields[key].value.trim().split(/[,，\s]+/).map(Number);
    if (parts.length !== 3 || !parts.every(Number.isFinite)) throw new Error('每组坐标或颜色需要三个数值。');
    return parts;
  }
  if (canChange) wireForm(form, async () => {
    const changed = [...drafts.values()];
    const changes = changed.flatMap(o => {
      const old = allowed.find(item => item.id === o.id);
      const fields = coords.filter(k => o[k] !== (old[k] ?? 0));
      return fields.length ? [{id:o.id,...Object.fromEntries(fields.map(k => [k,o[k]]))}] : [];
    });
    if (changed.some(o => coords.some(key => !Number.isFinite(o[key])))) throw new Error('请补全已调整物件的坐标。');
    const body = { feedbackId: row.id, version: p.scene.version, changes };
    if (row.allowCamera) body.camera = { position: vec('cameraPos'), target: vec('cameraTarget'), fov: fields.fov.valueAsNumber };
    if (row.allowLight) body.light = { euler: vec('lightEuler'), color: vec('lightColor'), illuminance: fields.illuminance.valueAsNumber };
    await save(body);
  });
  const keep = $('[data-keep]', form);
  keep.onclick = () => withButton(keep, () => save({ version: p.scene.version, feedbackId: row.id, keepCurrent: true }), form);
}
export function wireScene(p, services, refresh, restore, refreshServices) {
  const root = $('.scene-workbench'), objects = objectsOf(p), form = $('#transform', root), witness = currentWitness(p);
  const drafts = new Map(), fields = form?.elements;
  const restored = Array.isArray(restore) ? { changes: restore } : (restore || {});
  const coords = ['x','z','rotation'];
  const editable = !managed(p, services) && p.sceneControl?.state !== 'pausing' &&
    !(p.tasks || []).some(t => t.role === 'scene' && t.status === 'running');
  let view = null, selected = null, dead = false, pending = 0, invalid = false;
  const draft = previewDraft(p);
  let activeStage = draft?.stages.find(st => st.id === restored.stageId) || draft?.stages[0];
  let perspective = restored.perspective || (witness || draft ? 'camera' : 'free');
  const state = () => ({ selected, perspective, stageId: activeStage?.id, changes: [...drafts.values()] });
  async function mutate(endpoint, body, method = 'POST', modal = false, message) {
    pending++;
    try {
      const updated = await api(apiRoot(p) + '/' + endpoint, method, body);
      if (dead) return;
      if (endpoint === 'scene' && method === 'PATCH' && !modal) { drafts.clear(); invalid = false; }
      if (modal) closeDialog();
      await refresh(updated, { selected, perspective, stageId: activeStage?.id });
      if (message) notice(message);
    } finally { pending--; }
  }
  function select(key) {
    const o = objects.find(o => o.id === key);
    if (!o) return;
    selected = key;
    if (fields) {
      fields.object.value = key;
      for (const k of coords) fields[k].value = (drafts.get(key) || o)[k] ?? 0;
      invalid = false;
      syncEditState();
    }
    view?.select(key);
    root.querySelectorAll('[data-scw-asset]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.scwAsset === o.assetKey)));
  }
  function syncEditState() {
    if (form) $('button[type=submit]', form).disabled = !editable || invalid || !drafts.size;
    root.querySelectorAll('[data-review], [data-scw-act=pause], [data-scw-act=resume], [data-scw-act=adopt], [data-scw-act=feedback], [data-scw-act=manual]').forEach(b => { b.disabled = drafts.size > 0 || invalid; });
  }
  function setPerspective(next) {
    perspective = next === 'camera' ? 'camera' : 'free';
    root.querySelectorAll('[data-scw-view]').forEach(b => b.setAttribute('aria-pressed', String(Boolean(p.scene || draft) && b.dataset.scwView === perspective)));
    if (!p.scene && !draft) return;
    const camera = perspective === 'camera', img = $('.scw-witness', root), host = $('#viewport', root), label = $('.scw-frame-label', root);
    if (img) img.hidden = !camera;
    host.classList.toggle('scw-behind', Boolean(camera && img));
    host.classList.toggle('scw-locked', camera);
    host.inert = camera;
    if (camera && !img) view?.resetCamera();
    label.hidden = !camera && !managed(p, services);
    label.textContent = camera
      ? (draft ? activeStage.label + ' · 草稿镜头' : (img ? sourceLabel(witness) : '工作台玩家镜头') + ' · v' + p.scene.version)
      : '工作台自由视角';
  }
  if (p.scene) {
    view = sceneViewport($('#viewport', root), p.scene, select);
    for (const o of form ? restored.changes || [] : []) {
      if (objects.some(s => s.id === o.id)) { drafts.set(o.id, o); view.move(o); }
    }
    select(objects.some(o => o.id === restored.selected) ? restored.selected : objects[0]?.id);
  }
  function showStage(st) {
    activeStage = st;
    view?.destroy();
    const host = $('#viewport', root);
    view = sceneViewport(host, {
      sceneDraft: true, camera: draft.camera,
      objects: [{ id: st.id, name: st.label, x: 0, z: 0, modelUrl: st.url }],
    }, () => {});
    root.querySelectorAll('[data-scw-stage]').forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.scwStage === st.id)));
    setPerspective(perspective);
  }
  if (activeStage) {
    showStage(activeStage);
    root.querySelectorAll('[data-scw-stage]').forEach(btn => btn.onclick = () => {
      if (btn.dataset.scwStage !== activeStage.id) showStage(draft.stages.find(st => st.id === btn.dataset.scwStage));
    });
  } else setPerspective(perspective);
  root.querySelectorAll('[data-scw-view]').forEach(b => b.onclick = () => setPerspective(b.dataset.scwView));
  if (form) {
    fields.object.onchange = () => select(fields.object.value);
    for (const k of coords) {
      fields[k].disabled = !editable;
      fields[k].oninput = () => {
        const original = objects.find(o => o.id === selected);
        const values = Object.fromEntries(coords.map(k => [k, fields[k].valueAsNumber]));
        invalid = coords.some(k => !Number.isFinite(values[k]));
        if (!invalid && original) {
          const update = { id: selected, ...values };
          if (coords.some(k => values[k] !== (original[k] ?? 0))) drafts.set(selected, update);
          else drafts.delete(selected);
          view.move(update);
          if (perspective === 'camera') setPerspective('free');
        }
        syncEditState();
      };
    }
    wireForm(form, async () => {
      if (!editable || !drafts.size || invalid) return;
      try {
        await mutate('scene', { version: p.scene.version, changes: [...drafts.values()] }, 'PATCH', false, '已保存场景新版本');
      } catch (e) {
        if (e.status === 409 && !form.querySelector('[data-rebase]')) {
          const rebase = document.createElement('button');
          rebase.type = 'button'; rebase.className = 'scw-btn'; rebase.dataset.rebase = '';
          rebase.textContent = '载入最新版本并核对改动';
          rebase.onclick = () => withButton(rebase, async () => {
            const latest = await api(apiRoot(p));
            if (!dead) { await refresh(latest, state()); notice('已载入最新版本，请核对保留的坐标。'); }
          }, form);
          form.append(rebase);
        }
        throw e;
      }
    });
  }
  function importDraft() {
    const previous = latestDraft(p), cam = previous?.camera || { position: [12, 12, 16], target: [0, 1, 0], fov: 40 };
    const stages = previous?.stages || [{ id: 'opening', label: '开场布局' }, { id: 'expanded', label: '解锁后布局' }];
    showDialog('导入本地布局草稿', `<form id="scw-import-draft" class="form-stack"><p>各阶段共用同一镜头，每个 GLB 文件最大 8 MB。</p>
      ${stages.map(st => `<div class="scw-draft-input"><label class="field">阶段名称<input name="label-${html(st.id)}" value="${html(st.label)}" required maxlength="80"></label><label class="field">布局文件<input type="file" name="${html(st.id)}" accept=".glb,model/gltf-binary" required></label></div>`).join('')}
      <details><summary>共享镜头</summary><div class="form-stack">${fieldVector('cameraPos', '镜头位置（X, Y, Z）', cam.position)}${fieldVector('cameraTarget', '镜头朝向点（X, Y, Z）', cam.target)}<label class="field">视场角（度）<input type="number" name="fov" min="1" max="175" step="any" value="${html(cam.fov)}" required></label></div></details>
      ${formError}<button type="submit" class="scw-btn scw-primary">保存布局草稿</button></form>`);
    wireForm($('#scw-import-draft'), async f => {
      const vector = key => {
        const values = f.elements[key].value.trim().split(/[,，\s]+/).map(Number);
        if (values.length !== 3 || !values.every(Number.isFinite)) throw new Error('镜头位置和朝向各需要三个数值。');
        return values;
      };
      const files = await Promise.all(stages.map(async st => {
        const file = f.elements.namedItem(st.id).files[0];
        if (!file || file.size > 8 * 1024 * 1024) throw new Error('请选择 8 MB 以内的 GLB。');
        return { id: st.id, label: f.elements.namedItem('label-' + st.id).value.trim(), file: await readFile(file) };
      }));
      await mutate('scene-drafts', { baseVersion: previous?.version || 0, stages: files,
        camera: { position: vector('cameraPos'), target: vector('cameraTarget'), fov: f.elements.fov.valueAsNumber } }, 'POST', true, '已保存布局草稿');
    });
  }
  function versions() {
    const first = p.grayboxWitness;
    const versions = [...(p.sceneDrafts || [])].reverse().map(v =>
      `<article class="scw-receipt"><strong>草稿 v${html(v.version)}</strong><small>${html(at(v.createdAt))}</small>${v.stages.map(st => link(st.url, st.label + ' GLB')).join(' ')}</article>`);
    showDialog('场景版本', `<div class="scw-history">${versions.length ? '<section><h3>本地布局草稿</h3>' + versions.join('') + '</section>' : ''}<section><h3>${versions.length ? '引擎场景' : '当前版本'} ${p.scene ? 'v' + html(p.scene.version) : '· 尚未生成'}</h3>
      ${witness ? fileImage(witness) : p.scene ? '<p>当前版本的预览可在工作台查看，尚无已保存的镜头截图。</p>' : ''}
      ${finished(p) ? `<a class="scw-btn" href="${apiRoot(p)}/export" download>${p.status === 'complete' ? '下载已验收场景' : '下载待验收场景'}</a>` : ''}</section>
      ${first || !versions.length ? '<section><h3>首版灰盒</h3>' + (first ? fileImage(first) : '<p>等待首版灰盒保存。</p>') + '</section>' : ''}<section data-scw-approvals><h3>验收归档</h3><p>正在读取…</p></section></div>`);
    const area = $('[data-scw-approvals]');
    api(apiRoot(p) + '/approvals').then(data => {
      if (dead || !area.isConnected) return;
      area.innerHTML = '<h3>验收归档</h3>' + (data.approvals || []).map(r => `<div class="scw-receipt"><strong>场景 v${html(r.sceneVersion)}</strong><small>${html(at(r.approvedAt))}</small>${link(r.witness?.url, '验收截图')}${link(r.sceneUrl, '场景快照')}${r.scenePath ? `<code>${html(r.scenePath)}</code>` : ''}</div>`).join('');
      if (!data.approvals?.length) area.insertAdjacentHTML('beforeend', '<p>通过美术验收后会在这里保留凭证。</p>');
    }).catch(err => { if (!dead && area.isConnected) area.lastElementChild.textContent = err.message; });
  }
  function feedback(btn) {
    const selectedObj = objects.find(o => o.id === selected);
    const detail = { projectId: p.id, version: p.scene?.version ?? null, scopeLabel: selectedObj?.name || '首版布局',
      ...(p.scene && { editableIds: selected ? [selected] : [], lockedIds: objects.filter(o => o.id !== selected).map(o => o.id), allowCamera: false, allowLight: false }) };
    if (!draft && !btn.dispatchEvent(new CustomEvent('studio:scene-feedback', { bubbles: true, cancelable: true, detail }))) return;
    showDialog('反馈给地编', `<form id="scw-feedback" class="form-stack"><p>${p.scene ? '针对场景 v' + html(p.scene.version) + ' 提出意见。未勾选的物件会锁定。' : '意见将随首版布局一起提交。'}</p>
      ${p.scene ? scopeFields(objects, selected) : ''}<label class="field">美术反馈<textarea name="feedback" required maxlength="3000" rows="3" placeholder="描述希望调整的位置、方向或构图"></textarea></label>
      ${formError}<button class="scw-btn scw-primary" type="submit">提交地编反馈</button></form>`);
    const key = crypto.randomUUID();
    wireForm($('#scw-feedback'), async f => {
      const scope = p.scene ? scopeFrom(f, objects) : {};
      if (p.scene && !scope.editableIds.length && !scope.allowCamera && !scope.allowLight) throw new Error('请选择至少一个物件、镜头或灯光。');
      await mutate('scene-feedback', { version: p.scene?.version ?? null, ...scope, feedback: f.elements.feedback.value.trim(), requestId: key }, 'POST', true, '已提交地编反馈');
    });
  }
  function updateEditorConnection() {
    $('[data-editor-status]', root).textContent = editorStatus(p, services).label;
  }
  function engineInfo() {
    return checkConnections(engineName(p) + ' 引擎现场', refreshServices, showEngineInfo);
  }
  function showEngineInfo() {
    const { configured, connected, label, detail } = editorStatus(p, services), r = p.engineReceipt, locked = p.sceneControl?.paused;
    const startMenu = p.engine === 'unity' ? 'Tools → Playable Studio → Start Unity Bridge' : '扩展 → 启动美术地编 MCP';
    const offlineHelp = detail || `请打开目标工程并保存场景。若仍未连接，从「${startMenu}」启动地编桥。若没有这个菜单，请先为工程安装地编桥。`;
    const canSync = configured && p.scene && !locked && (!managed(p, services) || finished(p));
    showDialog(engineName(p) + ' 引擎现场', `<div class="form-stack scw-engine-info"><p>编辑器桥${html(label)}。</p>${connected === false && configured ? `<p>${html(offlineHelp)}</p>` : ''}${r ? `<p>最近保存的场景 v${html(r.sceneVersion)} · 引擎版本 ${html(r.engineVersion)}</p>${r.scenePath ? `<code>${html(r.scenePath)}</code>` : ''}` : '<p>尚无引擎保存回执。</p>'}
    ${locked && (managed(p, services) || r) ? '<p>请在对应编辑器中打开以上场景，保存改动后回到工作台交回现场。</p>' : ''}
    ${canSync ? button('sync', '同步当前场景到引擎') : ''}
    ${configured && managed(p, services) && p.status === 'review' && !locked ? button('adopt-review', '采用引擎手调版…') : ''}${formError}</div>`);
    const panel = $('.scw-engine-info'), sync = $('[data-scw-act=sync]',panel), adopt = $('[data-scw-act=adopt-review]', panel);
    if (sync) sync.onclick = () => withButton(sync, () => mutate('engine-sync', { version: p.scene.version }, 'POST', true, '已取得引擎保存回执'), panel);
    if (adopt) adopt.onclick = adoptReview;
  }
  function adoptReview() {
    showDialog('采用并验收引擎手调版', `<form id="scw-adopt" class="form-stack"><p>请先在 ${engineName(p)} 中保存手调结果。确认后将取回场景和镜头，完成核对并归档该版本。</p>${formError}<button class="scw-btn scw-primary" type="submit">采用并验收</button></form>`);
    wireForm($('#scw-adopt'), () => mutate('scene-agent', { mode: 'adopt', version: p.scene.version }, 'POST', true, '已采用并验收引擎手调版'));
  }
  function approve() {
    const usesEditor = managed(p, services);
    if (usesEditor && witness?.source !== 'engine') { engineInfo(); return; }
    const capture = !witness && !usesEditor ? view?.capture() : null;
    showDialog('确认当前版本的美术', `<form id="review-form" class="form-stack"><p>核对场景 v${html(p.scene.version)} 的模型、材质与布局。</p>${witness ? fileImage(witness) : capture ? `<img src="${html(capture)}" alt="当前版本的玩家镜头">` :
      `<p>工作台当前无法截取完整三维预览，请下载并复核场景，再上传此版本的验收截图。</p><a class="scw-btn" href="${apiRoot(p)}/export" download>下载待验收场景</a><label class="field">验收截图<input type="file" name="image" accept="image/png,image/jpeg,image/webp" required></label>`}
      ${formError}<div class="scw-controls"><button class="scw-btn scw-primary" type="submit">提交截图并确认</button><button type="button" class="scw-btn" data-cancel>返回检查</button></div></form>`);
    const f = $('#review-form');
    $('[data-cancel]', f).onclick = closeDialog;
    wireForm(f, async () => {
      const evidence = witness ? { witnessUrl: witness.url } : { source: capture ? 'webgl' : 'upload',
        image: capture ? { name: 'scene-v' + p.scene.version + '.png', dataUrl: capture } : await readFile(f.elements.image.files[0]) };
      await mutate('approve', { version: p.scene.version, ...evidence }, 'POST', true, '当前版本已通过美术验收');
    });
  }
  root.querySelectorAll('[data-scw-asset]').forEach(btn => btn.onclick = () => {
    const a = p.spec.assets.find(a => a.id === btn.dataset.scwAsset);
    const slots = objects.filter(o => o.assetKey === a.id);
    if (slots.length) select(slots[0].id);
    showDialog(a.name + ' · 场景实例', `<div class="scw-history"><p>${html((p.spec?.sceneItems || []).find(i => i.assetKey === a.id)?.layoutNotes?.join('。') || '查看此资产在场景中的摆放与模型绑定。')}</p>
      ${slots.length ? slots.map(o => `<article class="scw-receipt"><strong>${html(o.name)}</strong><code>${html(o.id)}</code><span>${html(o.assetVersion || '灰盒占位')}</span>
        <span>X ${html(o.x)} · Z ${html(o.z)} · ${html(o.rotation ?? 0)}°</span><button type="button" class="scw-btn" data-scw-select="${html(o.id)}">定位物件</button></article>`).join('') : '<p>布局完成后可查看具体实例。</p>'}</div>`);
    $('#dialog-body').querySelectorAll('[data-scw-select]').forEach(b => b.onclick = () => { closeDialog(); setPerspective('free'); select(b.dataset.scwSelect); });
  });
  root.querySelectorAll('[data-scw-act]').forEach(btn => btn.onclick = () => {
    const action = btn.dataset.scwAct;
    if (action === 'floor-edit') return editFloorDialog(p,wireForm,body=>mutate('scene-floors',body,'PATCH',true,'楼层已保存，正在复查'));
    if (action === 'versions') return versions();
    if (action === 'import-draft') return importDraft();
    if (action === 'engine') return engineInfo();
    if (action === 'feedback') return feedback(btn);
    if (action === 'approve') return approve();
    if (action === 'adopt-review') return adoptReview();
    if (action === 'manual') return sceneManualDialog(p, p.sceneFeedback.find(r => r.id === btn.dataset.row),
      body => mutate('scene', body, 'PATCH', true, '已处理本条意见'));
    if (['pause','resume','adopt'].includes(action)) return withButton(btn, () => mutate('scene-control', {
      action, version: p.scene?.version ?? null, expectedRevision: p.sceneControl?.revision ?? 0, requestId: crypto.randomUUID(),
    }));
    if (action === 'retry') return withButton(btn, () => mutate('retry', { taskKey: btn.dataset.task }));
  });
  return { state, snapshot: state, versions, updateEditorConnection, dirty: () => pending > 0 || invalid || (editable && drafts.size > 0), destroy() { dead = true; view?.destroy(); } };
}
