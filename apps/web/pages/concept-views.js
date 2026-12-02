import { html, readFile, url } from '../ui.js';
import { isSceneAsset } from '../../../shared/scene-kind.js';
import { MODEL_VIEW_LABELS, MAX_MODEL_INPUT_IMAGES } from '../../../shared/model-views.js';

const angleName = (angle) => MODEL_VIEW_LABELS[angle] ?? '角度未指定';
const pictures = (p, a) => p.artifacts.filter(f => f.assetKey === a.id && f.kind === 'concept-view');
const limitFor = (p, services) => p.mode === 'connected' ? services.maxModelInputImages || 1 : MAX_MODEL_INPUT_IMAGES;
const btn = (op, label, view = '', primary = false) =>
  '<button type="button" class="mw-btn' + (primary ? ' mw-primary' : '') + '" data-cv-action="' + op +
  '" data-angle="' + html(view) + '">' + html(label) + '</button>';

function angleOptions(selected, main = false, excluded = []) {
  return Object.entries(MODEL_VIEW_LABELS).filter(([key]) => (main || key !== 'unknown') && !excluded.includes(key))
    .map(([key, label]) => '<option value="' + key + '"' + (selected === key ? ' selected' : '') + '>' + html(label) + '</option>').join('');
}
function mainVersion(p, a, artifactId) {
  const concepts = p.artifacts.filter(f => f.kind === 'concept' && f.assetKey === a.id);
  const index = concepts.findIndex(f => f.id === artifactId);
  return index < 0 ? '历史主图' : '主图 v' + (concepts[index].version ?? index + 1);
}
function preview(file, alt) {
  const src = url(file?.url);
  return src ? '<a href="' + html(src) + '" target="_blank" rel="noopener"><img class="mw-source-image" src="' +
    html(src) + '" alt="' + html(alt) + '"></a>' : '';
}

export function modelInputFigures(p, a, model, concept) {
  let rows;
  if (model) {
    // Frozen artifact references include superseded versions. A historical GLB must
    // never appear to have been generated from the current concept selection.
    rows = model.inputViews ?? (model.inputArtifactIds || [])
      .filter(id => p.artifacts.some(f => f.id === id && f.kind === 'concept'))
      .map(artifactId => ({ artifactId, view: 'unknown' }));
  } else if (concept) {
    const group = a.conceptViews?.baseArtifactId === concept.id ? a.conceptViews : null;
    rows = [{ artifactId: concept.id, view: group?.primaryView || 'unknown' },
      ...(group?.selected || []).map(artifactId => ({ artifactId, view: p.artifacts.find(f => f.id === artifactId)?.view }))];
  } else rows = [];
  return rows.map(({ artifactId, view }, i) => {
    const file = p.artifacts.find(f => f.id === artifactId);
    const caption = i === 0 ? (view && view !== 'unknown' ? '主图 · ' + angleName(view) : '主图') : angleName(view);
    return '<figure>' + (file ? preview(file, a.name + (i ? ' · ' + caption : '完整概念图')) : '<p>来源图已不可用</p>') +
      '<figcaption>' + html(caption) + '</figcaption></figure>';
  }).join('');
}

export function conceptViewsPanel(p, a, main, active, editable, services) {
  if (a.match?.status === 'reuse' || isSceneAsset(a)) return '';
  if (!main?.id) {
    const reserved = a.conceptViews?.status === 'reserved';
    return '<section class="mw-card" data-concept-views><header class="mw-cardhead"><h3>建模视角</h3></header>' +
      '<div class="mw-pad mw-views-body"><p>' + (reserved ? '主图生成后，这件资产会等待你确认视角，再开始建模。' :
      '默认使用主图自动建模。需要补图时，可提前让这件资产等待确认。') + '</p>' +
      (reserved ? btn('unreserve', '恢复自动建模') : btn('reserve', '主图生成后先确认建模视角')) + '</div></section>';
  }
  const history = pictures(p, a);
  const currentMain = main.id === active?.id;
  const group = a.conceptViews?.baseArtifactId === main.id ? a.conceptViews : null;
  const selected = group?.selected || [];
  const accessible = currentMain && editable;
  const editing = group?.status === 'editing';
  const tasks = (p.tasks || []).filter(t => t.assetKey === a.id && t.baseConceptId === main.id && t.viewAngle);
  const angles = new Set([
    ...history.filter(f => currentMain || f.baseArtifactId === main.id).map(f => f.view),
    ...tasks.filter(t => t.status !== 'skipped').map(t => t.viewAngle),
  ]);
  if (!accessible && !angles.size && !group) return '';
  const max = limitFor(p, services);
  const confirmed = group?.status === 'confirmed';
  const groupCount = selected.length + 1;
  const reserved = a.conceptViews?.status === 'reserved';
  const stale = currentMain && !group && Boolean(a.conceptViews?.baseArtifactId);
  const status = !currentMain ? '历史主图' : editing || stale || reserved ? '待确认' : confirmed ? '已确认 · ' + groupCount + ' 张' : '仅主图';
  const tools = accessible && !editing ? btn('begin', confirmed ? '调整建模视角' : stale ? '重新确认建模视角' : reserved ? '选择建模视角' : '补充视角') : '';
  const rows = [...angles].map(view => {
    const versions = history.filter(f => f.view === view && (currentMain || f.baseArtifactId === main.id));
    const picked = versions.find(f => selected.includes(f.id));
    const file = picked || versions.findLast(f => f.baseArtifactId === main.id) || versions.at(-1);
    const task = tasks.findLast(t => t.viewAngle === view);
    const pending = ['queued', 'waiting', 'running'].includes(task?.status);
    const failed = ['failed', 'blocked'].includes(task?.status);
    const state = !currentMain ? '' : pending ? '正在补画' : failed ? '补画失败' : picked ? '已选' : '未选';
    const version = file ? mainVersion(p, a, file.baseArtifactId) + ' · v' + file.version : '';
    return '<article class="mw-view-slot"><div><strong>' + html(angleName(view)) + '</strong> <small>' +
      html(state) + '</small></div>' + (file ? preview(file, a.name + ' · ' + angleName(view)) : '') +
      (version ? '<small>' + html(version) + '</small>' : '') +
      (failed ? '<p role="status">' + html(task.error || '生成未完成') + '</p>' : '') +
      (accessible && editing ? '<div class="mw-tools">' + btn('add', pending ? '替换此角度' : '重做此角度', view) +
        (versions.length ? btn('choose', '选版本（' + versions.length + '）', view) : '') +
        (picked ? btn('remove', '取消选用', view) : '') + '</div>' :
        (versions.length > 1 ? '<details><summary>历史版本（' + versions.length + '）</summary>' + versions.map(f =>
          '<figure>' + preview(f, angleName(view) + ' v' + f.version) + '<figcaption>' +
          html(mainVersion(p, a, f.baseArtifactId) + ' · v' + f.version) + '</figcaption></figure>').join('') + '</details>' : '')) + '</article>';
  }).join('');
  const waiting = tasks.some(t => ['queued', 'waiting', 'running'].includes(t.status));
  const note = !currentMain ? '这里显示这版主图的补图记录。' :
    editing ? (p.mode === 'connected' ? '选择同一资产的不同角度，确认后用于建模。' :
      '本地样例可上传和选用视角图。自动补画需在接入生图服务的项目中使用。') :
    (stale ? '主图版本已更新。旧视角图需重新选用。' : reserved ? '主图已就绪，建模正在等待你确认输入。' : '');
  return '<section class="mw-card" data-concept-views><header class="mw-cardhead"><h3>建模视角</h3><div class="mw-tools"><span class="mw-meta">' +
    html(status) + '</span>' + tools + '</div></header><div class="mw-pad mw-views-body">' +
    '<span class="mw-meta">' + html(mainVersion(p, a, main.id)) +
    (currentMain ? ' · 已选 ' + groupCount + ' 张 / 上限 ' + max + ' 张（含主图）' : '') + '</span>' +
    (note ? '<p>' + html(note) + '</p>' : '') + (rows ? '<div class="mw-view-grid">' + rows + '</div>' : '') +
    (editing && accessible ? '<div class="mw-tools">' + btn('add', '添加视角') + btn('single', '仅用主图') +
      '<button class="mw-btn mw-primary" type="button" data-cv-action="confirm"' + (groupCount > max || waiting ? ' disabled' : '') +
      '>确认建模输入</button></div>' + (groupCount > max ? '<p>已选数量超过当前模型上限。请减少视角，或在模型设置中切换服务。</p>' : '') +
      (waiting ? '<p>补图完成后可确认，也可以选择仅用主图。</p>' : '') : '') + '</div></section>';
}

export function handleViewAction(button, p, a, main, services, { post, submit, showForm }) {
  const { cvAction: action, angle } = button.dataset;
  if (action === 'reserve' || action === 'unreserve') {
    return submit(button, () => post('concept-views', { action, assetKey: a.id, expectedRevision: a.conceptViews?.revision || 0 }),
      action === 'reserve' ? '已设置建模前确认视角' : '已恢复自动建模');
  }
  if (!main?.id) return;
  const all = pictures(p, a);
  const group = a.conceptViews?.baseArtifactId === main.id ? a.conceptViews : null;
  const base = { assetKey: a.id, baseArtifactId: main.id, expectedRevision: a.conceptViews?.revision || 0 };
  const send = (action, args = {}) => post('concept-views', { ...base, action, ...args });
  if (action === 'begin') return submit(button, () => send('begin'), '已开始编辑这件资产的建模视角');
  if (action === 'remove')
    return submit(button, () => send('select', { view: angle, artifactId: null }), '已取消选用');
  if (action === 'single') return showForm('仅用主图建模', '<p>将取消本组补画任务，并采用当前主图。已保存的补图可在历史版本中查看。</p>',
    '确认仅用主图', () => send('single'), '已确认单图输入');
  if (action === 'confirm') return showForm('确认建模输入',
    '<p>' + html(a.name) + ' · ' + (1 + (group?.selected?.length || 0)) + ' 张图片</p>' +
    '<label>主图角度<select name="primaryView">' + angleOptions(group?.primaryView || 'unknown', true, all.filter(f => group?.selected.includes(f.id)).map(f => f.view)) + '</select></label>',
    '确认使用这组图', form => send('confirm', { primaryView: form.elements.primaryView.value }), '已确认建模输入');
  if (action === 'choose') {
    const versions = all.filter(f => f.view === angle).reverse();
    return showForm('选用' + angleName(angle) + '版本', versions.map((f, i) => {
      const checked = group?.selected?.includes(f.id);
      const text = mainVersion(p, a, f.baseArtifactId) + ' · v' + f.version;
      return '<label class="mw-pick-view"><input type="radio" name="version" required value="' + html(f.id) + '"' +
        (checked || (i === 0 && !versions.some(x => group?.selected?.includes(x.id))) ? ' checked' : '') + '>' +
        '<img src="' + html(url(f.url)) + '" alt="' + html(angleName(angle) + ' ' + text) + '"><span>' + html(text) +
        (f.baseArtifactId !== main.id ? ' · 历史主图' : '') + '</span></label>';
    }).join(''), '选用此版本', form => send('select', { view: angle, artifactId: form.elements.version.value }), '已选用视角版本');
  }
  if (action !== 'add') return;
  const anglePending = (p.tasks || []).some(t => t.assetKey === a.id && t.baseConceptId === main.id && t.viewAngle === angle &&
    ['queued', 'running', 'waiting'].includes(t.status));
  const canGenerate = p.mode === 'connected' && Boolean(services.modelStages?.concept) && !anglePending;
  const options = angle ? '<p>角度 · ' + html(angleName(angle)) + '</p>' :
    '<label>补图角度<select name="view">' + angleOptions('left') + '</select></label>';
  const form = showForm(angle ? '重做' + angleName(angle) + '视角' : '添加视角',
    options + (canGenerate ? '<label>来源<select name="method"><option value="upload">上传图片</option>' +
      '<option value="generate">根据主图自动补画</option></select></label>' : '') +
    '<label data-cv-upload>视角图（PNG、JPEG 或 WebP，最大 10 MB）<input type="file" name="image" required accept="image/png,image/jpeg,image/webp"></label>' +
    (!canGenerate ? '<p>' + (anglePending ? '这个角度正在补画。上传图片可替换当前任务。' : p.mode === 'connected' ? '当前未配置概念图生成服务，可上传已有的视角图。' :
      '本地样例使用上传图片。') + '</p>' : '') +
    '<label>修改说明（选填）<textarea name="feedback" maxlength="3000" rows="3"></textarea></label>',
    '保存视角图', async form => {
      const view = angle || form.elements.view.value;
      const args = { view, feedback: form.elements.feedback.value.trim() };
      if (form.elements.method?.value === 'generate') return send('generate', args);
      const file = form.elements.image.files[0];
      if (!file || file.size > 10 * 1024 * 1024) throw new Error('请选择 10 MB 以内的视角图。');
      return send('upload', { ...args, image: await readFile(file) });
    }, '已更新视角任务');
  if (canGenerate) form.elements.method.onchange = () => {
    const upload = form.elements.method.value === 'upload';
    form.querySelector('[data-cv-upload]').hidden = !upload;
    form.elements.image.required = upload;
    form.querySelector('[type=submit]').textContent = upload ? '保存视角图' : '开始补画';
  };
}
