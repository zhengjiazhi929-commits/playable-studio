import { api, html, id } from '../ui.js';
import { pendingSpecTab, workbenchIcon as icon } from './spec-workbench.js';

// The draft belongs to the project, including when the central workbench changes tabs.
const sessions = new Map();
const targetNames = { project: '整个项目', rules: '玩法规则', assets: '资产清单', layout: '场景要求', acceptance: '验收标准', scene: '场景调整', model: '模型返修' };
const stageNames = { concept: '2D 概念图', segment: '组件拆分', model: '3D 模型' };
function draftFor(projectId) {
  if (!sessions.has(projectId)) {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem('studio-chat/' + projectId)); } catch {}
    sessions.set(projectId, { text: '', target: 'project', slot: '', scrollTop: null, atEnd: true, ...saved, sending: false });
  }
  return sessions.get(projectId);
}
function save(projectId, draft) {
  try {
    sessionStorage.setItem('studio-chat/' + projectId, JSON.stringify({
      text: draft.text, target: draft.target, slot: draft.slot, model: draft.model, stage: draft.stage,
      requestId: draft.requestId, signature: draft.signature,
    }));
  } catch {}
}
function messagesFor(p) {
  if (p.conversation?.length) return p.conversation;
  return p.brief ? [{ role: 'user', content: p.brief }] : [];
}
function targets(p) {
  const scopes = ['project'];
  if (p.status === 'draft' && p.spec?.revision) scopes.push('rules', 'assets', 'layout', 'acceptance');
  if (p.status !== 'draft') scopes.push('model', 'scene');
  return scopes;
}
function sceneTargets(p, selected) {
  const choices = (p.scene?.objects || []).map(o => [o.id, o.name + ' · ' + o.id]);
  choices.push(['_camera', '目标镜头'], ['_light', '场景灯光']);
  return '<option value="">选择要调整的对象</option>' + choices.map(([key, label]) => '<option value="' + html(key) + '"' +
    (selected === key ? ' selected' : '') + '>' + html(label) + '</option>').join('');
}
const readyCandidates = new Set(['pending', 'approved', 'adopted']);
export function chatModelState(p) {
  if (p.status === 'draft') return [];
  const started = new Set((p.tasks || []).filter(t => t.op === 'brief').map(t => t.key));
  return (p.spec?.assets || []).map(asset => {
    const { version, status } = asset.modelCandidate || {};
    const eligible = asset.match?.status === 'new' && readyCandidates.has(status) && started.has('brief:' + asset.id);
    const state = eligible ? 'v' + version : asset.match?.status === 'reuse' ? '目录模型' :
      status === 'revision_requested' ? '正在返修' : '等待候选模型';
    return { assetKey: asset.id, name: asset.name, state, version: eligible ? version : null };
  });
}
function modelOption(row) {
  return JSON.stringify([row.assetKey, row.version]);
}
function modelStageOptions(p, choice, stage) {
  const row = chatModelState(p).find(item => item.version != null && modelOption(item) === choice);
  const asset = row && p.spec.assets.find(item => item.id === row.assetKey);
  return '<option value="">按意见判断</option>' + Object.entries(stageNames)
    .filter(([key]) => key !== 'segment' || (asset?.parts?.length || 0) > 1)
    .map(([key, name]) => '<option value="' + key + '"' + (stage === key ? ' selected' : '') + '>' + name + '</option>').join('');
}
function modelTargets(p, selected) {
  const rows = chatModelState(p);
  const hasCandidate = rows.some(row => row.version != null);
  return '<option value="">' + (hasCandidate ? '选择要返修的模型版本' : '暂时没有可返修的模型') + '</option>' +
    rows.map(row => '<option value="' + html(modelOption(row)) + '"' + (row.version == null ? ' disabled' : '') +
      (row.version != null && selected === modelOption(row) ? ' selected' : '') + '>' + html(row.name + ' · ' + row.state) + '</option>').join('');
}
function messageHTML(p, message, specLink) {
  const user = message.role === 'user';
  const target = user && message.target && message.target !== 'project' ? targetNames[message.target] : '';
  const assetName = message.assetKey && p.spec?.assets?.find(a => a.id === message.assetKey)?.name;
  const subject = [target, assetName, message.version ? 'v' + message.version : '', stageNames[message.fromStage]].filter(Boolean).join(' · ');
  return '<article class="pc-message' + (user ? ' pc-user' : '') + '"><header><span class="pc-avatar">' + icon(user ? 'user' : 'assets') +
    '</span><span>' + (user ? '你' : '制作规划') + '</span>' + (subject ? '<span class="pc-subject">' + html(subject) + '</span>' : '') +
    '</header><div class="pc-message-body">' + html(message.content) + '</div>' +
    (specLink ? '<a class="pc-doc-link" href="' + specLink + '">' + icon('doc') + '查看项目规格' + icon('chevron') + '</a>' : '') + '</article>';
}
export function chatHTML(p) {
  const draft = draftFor(p.id), messages = messagesFor(p);
  const allowed = targets(p);
  if (!allowed.includes(draft.target)) { draft.target = 'project'; draft.slot = ''; }
  const linkIndex = messages.findIndex(message => message.role === 'assistant');
  return '<aside id="project-chat" aria-labelledby="pc-title"><div class="pc-header"><div>' + icon('chat') + '<h2 id="pc-title">项目对话</h2></div><p>' +
    html(p.title) + '的全部讨论</p></div><div class="pc-history" role="log" aria-live="polite" aria-relevant="additions"><div class="pc-history-inner">' +
    messages.map((msg, i) => messageHTML(p, msg, i === linkIndex && p.spec?.revision ? '#/p/' + id(p.id) + '/overview' : '')).join('') +
    '</div></div><form class="pc-form"><label class="pc-sr-only" for="pc-text">给整个项目提问或提出修改</label>' +
    '<textarea id="pc-text" maxlength="3000" placeholder="给这个项目提问或提出修改…" rows="2" required>' + html(draft.text) + '</textarea>' +
    '<div class="pc-compose-actions"><label class="pc-scope"><span class="pc-sr-only">消息对象</span><select name="target">' +
    allowed.map(key => '<option value="' + key + '"' + (key === draft.target ? ' selected' : '') + '>' + targetNames[key] + '</option>').join('') +
    '</select></label><button class="pc-send" type="submit" aria-label="发送项目消息"' + (draft.sending ? ' disabled' : '') + '>' + icon('send') + '</button></div>' +
    '<label class="pc-slot" ' + (draft.target !== 'scene' ? 'hidden' : '') + '><span>调整对象</span><select name="slot">' + sceneTargets(p, draft.slot) + '</select></label>' +
    '<label class="pc-slot" ' + (draft.target !== 'model' ? 'hidden' : '') + '><span>返修模型</span><select name="model">' + modelTargets(p, draft.model) + '</select></label>' +
    '<label class="pc-slot" ' + (draft.target !== 'model' || !draft.model ? 'hidden' : '') + '><span>返修起点</span><select name="stage">' + modelStageOptions(p, draft.model, draft.stage) + '</select></label>' +
    '<p class="pc-pending" role="status"' + (draft.sending ? '' : ' hidden') + '>正在处理这条消息…</p>' +
    '<p class="pc-error" role="alert"' + (draft.error ? '' : ' hidden') + '>' + html(draft.error || '') + '</p></form></aside>';
}
export function wireChat(p, refresh) {
  const root = document.querySelector('#project-chat');
  if (!root) return { dirty: () => false, destroy() {} };
  const draft = draftFor(p.id), form = root.querySelector('.pc-form'), box = form.querySelector('textarea');
  const log = root.querySelector('.pc-history'), scope = form.elements.target, slot = form.elements.slot, model = form.elements.model, stage = form.elements.stage;
  function pending(busy) {
    form.querySelector('.pc-send').disabled = busy;
    form.querySelector('.pc-pending').hidden = !busy;
  }
  function error(message) {
    draft.error = message;
    const field = form.querySelector('.pc-error');
    field.textContent = message;
    field.hidden = !message;
  }
  function update() {
    draft.text = box.value;
    draft.target = scope.value;
    draft.slot = slot.value;
    if (draft.model !== model.value) stage.innerHTML = modelStageOptions(p, model.value, '');
    draft.model = model.value;
    draft.stage = stage.value;
    save(p.id, draft);
    slot.closest('label').hidden = scope.value !== 'scene';
    model.closest('label').hidden = scope.value !== 'model';
    stage.closest('label').hidden = scope.value !== 'model' || !model.value;
  }
  async function submit(event) {
    event.preventDefault();
    if (draft.sending) return;
    update();
    const text = draft.text.trim();
    if (!text) { box.focus(); return; }
    const pendingTab = pendingSpecTab(p.id);
    if (p.status === 'draft' && scope.value === 'project' && pendingTab && /^(?:请)?(?:确认规格[，,、\s]*)?(?:启动生产|开始制作)[。！!\s]*$/.test(text))
      return error('请先保存或取消「' + targetNames[pendingTab] + '」中的编辑，再开始制作。');
    const body = { text };
    if (scope.value !== 'project') body.target = scope.value;
    if (scope.value === 'scene') {
      if (p.scene) body.version = p.scene.version;
      if (slot.value === '_camera') body.allowCamera = true;
      else if (slot.value === '_light') body.allowLight = true;
      else if (slot.value) body.editableIds = [slot.value];
      else if (p.scene) return error('请选择要调整的物件、镜头或灯光。');
    }
    if (scope.value === 'model') {
      const rows = chatModelState(p), selected = rows.find(row => row.version != null && modelOption(row) === model.value);
      if (!selected) return error(rows.some(row => row.version != null) ? '请选择要返修的模型版本。' : '新做模型通过结构校验后，可以在这里选择版本并提交返修意见。');
      Object.assign(body, { assetKey: selected.assetKey, version: selected.version });
      if (stage.value) body.fromStage = stage.value;
    }
    const signature = JSON.stringify(body);
    if (signature !== draft.signature || !draft.requestId) {
      draft.signature = signature;
      draft.requestId = crypto.randomUUID();
    }
    body.requestId = draft.requestId;
    save(p.id, draft);
    draft.sending = true;
    draft.atEnd = true;
    error('');
    pending(true);
    try {
      const updated = await api('/api/projects/' + id(p.id) + '/conversation', 'POST', body);
      if (draft.text.trim() === text) draft.text = '';
      draft.signature = null;
      draft.requestId = null;
      save(p.id, draft);
      draft.sending = false;
      // Rendering while a reply is in flight may change which form is visible.
      await draft.onResult?.(updated);
    } catch (err) {
      draft.sending = false;
      draft.error = err.message;
      draft.onResult?.(null, err);
    }
  }
  function keydown(event) {
    if (event.key === 'Enter' && !event.isComposing && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      form.requestSubmit();
    }
  }
  const onResult = (updated, err) => {
    pending(false);
    if (err) return error(err.message);
    if (box.value !== draft.text) box.value = draft.text;
    return refresh(updated);
  };
  stage.closest('label').hidden = scope.value !== 'model' || !model.value;
  draft.onResult = onResult;
  form.addEventListener('submit', submit);
  form.addEventListener('input', update);
  form.addEventListener('change', update);
  box.addEventListener('keydown', keydown);
  const scroll = requestAnimationFrame(() => {
    log.scrollTop = draft.atEnd || draft.scrollTop === null ? log.scrollHeight : draft.scrollTop;
  });
  return {
    dirty: () => draft.sending || document.activeElement === box || form.contains(document.activeElement),
    destroy() {
      cancelAnimationFrame(scroll);
      draft.scrollTop = log.scrollTop;
      draft.atEnd = log.scrollHeight - log.clientHeight - log.scrollTop < 18;
      if (draft.onResult === onResult) draft.onResult = null;
      form.removeEventListener('submit', submit);
      form.removeEventListener('input', update);
      form.removeEventListener('change', update);
      box.removeEventListener('keydown', keydown);
    },
  };
}
