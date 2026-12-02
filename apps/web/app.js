import { $, api, checkConnections, editorConnection, html, id, notice, pill, showDialog } from './ui.js';
import { icon } from './icons.js';
import { creation, wireCreation, libraryShell, wireLibrary } from './pages/forms.js';
import { projectHTML, wireProject } from './pages/project.js';
import { specHTML, wireSpec, pendingSpecTab } from './pages/spec-workbench.js';
import { chatHTML, chatModelState, wireChat } from './pages/conversation.js';
import { modelHTML, modelStages, wireModels } from './pages/models.js';
import { spritesHTML, wireSprites } from './pages/game-sprites.js';
import { sceneHTML, wireScene } from './pages/scene-workbench.js';
import { modelStageLabels, openModelSettings } from './pages/model-settings.js';

const main = $('#main-content'),
  frame = $('#studio-frame'),
  nav = $('#project-nav'),
  chat = $('#chat-pane');
const sections = {
  overview: '项目规格',
  rules: '玩法规则',
  assets: '资产清单',
  layout: '场景要求',
  acceptance: '验收标准',
  models: '3D 模型制作',
  scene: '地编',
  flow: '生产流程',
  logs: '运行记录',
};
const specSections = new Set(['overview', 'rules', 'assets', 'layout', 'acceptance']);
let services = {},
  project,
  contentUI,
  chatUI,
  chatId,
  chatKey,
  poll,
  sequence = 0,
  revision = 0,
  routeTab,
  viewKey;

function parts() {
  return location.hash
    .slice(1)
    .split('/')
    .filter(Boolean)
    .map((v) => {
      try {
        return decodeURIComponent(v);
      } catch {
        return v;
      }
    });
}
function menuLink(href, key, text, active, extra = '') {
  return `<a href="${href}" ${active ? 'aria-current="page"' : ''}>${icon(key)}<span>${html(text)}</span>${extra}</a>`;
}
async function refreshServices() {
  Object.assign(services, await api('/api/status'));
  contentUI?.updateEditorConnection?.();
  contentUI?.updateModelCapabilities?.();
  $('#create input[name="mode"]:checked')?.dispatchEvent(new Event('change'));
}
function serviceInfo() {
  if (services.publicDemo) {
    showDialog('体验空间', '<p>使用本地样例生成规格和演示素材。项目按浏览器独立保存，公司模型服务与本机编辑器连接仅在私人工作台中管理。</p>');
    return;
  }
  const providers = services.embeddingBackends;
  const separateProviders = providers && providers.local !== providers.connected;
  const rows = Object.entries(modelStageLabels).map(([key, label]) => [label, services.modelStages?.[key] ? '已配置' : '未配置']);
  rows.push([separateProviders ? '本地向量检索' : '向量检索', providers?.local || services.embeddingBackend || '本地']);
  if (separateProviders) rows.push(['公司项目向量检索', providers.connected]);
  const engines = ['cocos', 'unity'];
  for (const engine of engines)
    rows.push([
      engine === 'cocos' ? 'Cocos Creator' : 'Unity',
      editorConnection(services, engine).label,
    ]);
  showDialog(
    '服务连接',
    '<button type="button" class="outline" data-model-settings>模型设置</button><dl class="connection-list">' +
      rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${html(v)}</dd></div>`).join('') +
      '</dl>' +
      (engines.some((engine) => editorConnection(services, engine).connected === false)
        ? '<p>打开带桥接插件的目标工程，等编辑器加载完成后再查看连接状态。</p>'
        : ''),
  );
  $('[data-model-settings]').onclick = () => openModelSettings(refreshServices);
}
function navHTML(p, tab, page) {
  if (!p)
    return `<h2>工作区</h2><nav>${menuLink('#/', 'folder', '项目首页', page !== 'library')}${menuLink('#/library', 'cube', '资产目录', page === 'library')}</nav><footer><button data-services>${icon('link')}服务连接</button></footer>`;
  const base = '#/p/' + id(p.id) + '/';
  const link = (t, i, tail = '') => menuLink(base + t, i, sections[t], tab === t, tail);
  const stage = (role) => {
    const tasks = (p.tasks || []).filter((t) => t.role === role);
    if (role === 'scene' && !p.scene && p.sceneDrafts?.length) return '布局草稿';
    if (p.status === 'draft' || !tasks.length) return '未开始';
    if (tasks.some((t) => ['failed', 'blocked'].includes(t.status))) return '待处理';
    if (tasks.every((t) => ['skipped', 'done'].includes(t.status))) return '已完成';
    return tasks.every((t) => ['waiting', 'queued'].includes(t.status)) ? '待执行' : '进行中';
  };
  const specNav = specSections.has(tab)
    ? '<div class="nav-sub">' +
      link('rules', 'rules') +
      link('assets', 'cube') +
      link('layout', 'scene') +
      link('acceptance', 'checklist') +
      '</div>'
    : '';
  let productionNav = link('models', 'cube', '<small>' + stage('art') + '</small>');
  if (tab === 'models') {
    const selected = parts()[3] || 'brief';
    const steps = [
      ['brief', '美术描述', 'file'],
      ['concept', '2D 概念图', 'grid'],
      ['sprites', '2D 游戏素材', 'grid'],
      ['model', '3D 模型', 'cube'],
      ['import', '引擎与材质', 'link'],
      ['review', '美术验收', 'checklist'],
    ];
    productionNav +=
      '<div class="nav-sub">' +
      steps.map(([key, name, i]) => menuLink(base + 'models/' + key, i, name, key === selected)).join('') +
      '</div>';
  }
  productionNav += link('scene', 'scene', '<small>' + stage('scene') + '</small>');
  if (tab === 'scene')
    productionNav +=
      '<div class="nav-sub">' +
      menuLink(base + 'scene', 'scene', '场景工作台', true) +
      '<button type="button" data-nav-versions>' +
      icon('file') +
      '场景版本</button></div>';
  return `<h2>项目内容</h2><nav>${link('overview', 'folder')}${specNav}<h3>制作进度</h3>${productionNav}<h3>项目记录</h3>${link('flow', 'grid')}${link('logs', 'file')}</nav><footer>${menuLink('#/library', 'cube', '资产目录', false)}<button data-services>${icon('link')}服务连接</button></footer>`;
}
function header(p, page) {
  $('#crumb').innerHTML = p
    ? `<a href="#/">项目</a><i>/</i><b>${html(p.title)}</b>`
    : '<b>' + (page === 'library' ? '资产目录' : '工作区') + '</b>';
  const actions = $('#header-actions');
  if (!p) {
    actions.innerHTML = '';
    delete actions.dataset.state;
    return;
  }
  const ready = Boolean(p.plannedAt || p.spec?.revision);
  const blocked = ready && !p.spec.assets.length;
  const headerKey = [p.id, p.status, ready, blocked, routeTab === 'scene'].join('/');
  if (actions.dataset.state === headerKey) return;
  actions.dataset.state = headerKey;
  const status = p.status === 'draft' && ready ? '<span class="phase-dot">规格核对</span>' : pill(p.status);
  const op = p.status === 'draft' ? (ready ? 'start' : 'plan') : null;
  actions.innerHTML =
    status +
    (op
      ? `<button class="btn header-start" data-op="${op}" ${blocked ? 'disabled title="请先在资产清单中添加需要制作的模型"' : ''}>${op === 'start' ? '开始制作' : '生成项目规格'} ${icon('arrow')}</button>`
      : p.status === 'complete' && routeTab !== 'scene'
        ? `<a class="btn" href="/api/projects/${id(p.id)}/export" download>下载美术包</a>`
        : '');
}
function layout(p, tab, page) {
  frame.classList.toggle('in-project', Boolean(p));
  document.body.classList.toggle('has-project', Boolean(p));
  chat.hidden = !p;
  $('#chat-toggle').hidden = !p;
  $('#nav-toggle').hidden = false;
  const markup = navHTML(p, tab, page);
  if (nav.dataset.source !== markup) {
    nav.innerHTML = markup;
    nav.dataset.source = markup;
  }
  header(p, page);
}
function renderChat(p) {
  const key = JSON.stringify([
    p.conversation,
    p.status,
    p.spec?.revision,
    p.brief,
    chatModelState(p),
    p.scene?.version,
    p.scene?.objects?.map((o) => [o.id, o.name]),
  ]);
  if (chatId === p.id && key === chatKey) return;
  const editor = chatId === p.id && document.activeElement?.id === 'pc-text' ? document.activeElement : null;
  const selection = editor ? [editor.selectionStart, editor.selectionEnd] : null;
  chatUI?.destroy?.();
  chat.innerHTML = chatHTML(p);
  chatId = p.id;
  chatKey = key;
  chatUI = wireChat(p, async () => {
    if (parts()[1] === p.id) await fetchLatest(sequence);
  });
  if (selection) {
    const box = chat.querySelector('#pc-text');
    box?.focus({ preventScroll: true });
    box?.setSelectionRange(...selection);
  }
}
function localViewKey(p, tab) {
  // A chat note should never reset a camera or dismiss an open comparison.
  const { conversation, updatedAt, events, ...rest } = p;
  return JSON.stringify(tab === 'logs' ? [rest, events] : rest);
}
function render(p, token, carry, force = false) {
  if (token !== sequence) return;
  project = p;
  const tab = routeTab,
    key = localViewKey(p, tab);
  layout(p, tab, 'p');
  renderChat(p);
  if (force || key !== viewKey) {
    if (
      !force &&
      (contentUI?.dirty?.() ||
        $('#viewer').open ||
        (main.contains(document.activeElement) &&
          document.activeElement.matches('input,textarea,select,[contenteditable=true]')))
    )
      return;
    const restore = carry ?? contentUI?.snapshot?.();
    const scroll = main.scrollTop;
    contentUI?.destroy?.();
    viewKey = key;
    const refresh = async (unused, state) => {
      if (token === sequence) await fetchLatest(token, state, true);
    };
    const state = { stage: parts()[3], assetId: parts()[4], ...restore };
    if (specSections.has(tab)) {
      main.innerHTML = specHTML(p, tab);
      contentUI = wireSpec(p, tab, refresh);
    } else if (tab === 'models' && parts()[3] === 'sprites') {
      main.innerHTML = spritesHTML(p);
      contentUI = wireSprites(p, refresh);
    } else if (tab === 'models') {
      main.innerHTML = modelHTML(p, state, services);
      contentUI = wireModels(p, refresh, state, services);
    } else if (tab === 'scene') {
      main.innerHTML = sceneHTML(p, services);
      contentUI = wireScene(p, services, refresh, restore, refreshServices);
    } else {
      main.innerHTML = projectHTML(p, tab);
      contentUI = wireProject(p, refresh);
    }
    main.scrollTop = scroll;
  }
}
async function fetchLatest(token, carry, force = false) {
  if (token !== sequence || !project) return;
  const guard = ++revision;
  const data = await api('/api/projects/' + id(project.id));
  if (guard === revision && token === sequence) render(data, token, carry, force);
}
function schedule(token) {
  clearTimeout(poll);
  poll = setTimeout(
    async () => {
      if (token !== sequence || !project) return;
      try {
        await fetchLatest(token);
      } catch (e) {
        if (token === sequence) notice(e.message, true);
      }
      if (token === sequence) schedule(token);
    },
    project?.status === 'running' ? 1000 : 3000,
  );
}
function drawers(which = '') {
  for (const name of ['nav', 'chat']) {
    const open = name === which;
    document.body.classList.toggle(name + '-open', open);
    $('#' + name + '-toggle').setAttribute('aria-expanded', String(open));
  }
}
async function route() {
  const token = ++sequence;
  clearTimeout(poll);
  contentUI?.destroy?.();
  contentUI = null;
  viewKey = null;
  const [page, key, target, stage] = parts();
  project = null;
  if (page !== 'p' || key !== chatId) {
    chatUI?.destroy?.();
    chatUI = null;
    chatKey = chatId = null;
    chat.innerHTML = '';
  }
  drawers();
  if ($('#viewer').open) $('#viewer').close();
  main.scrollTop = 0;
  main.innerHTML = '<div class="busy">正在读取工作台…</div>';
  try {
    if (page === 'p' && key) {
      routeTab = Object.hasOwn(sections, target) ? target : 'overview';
      const [p] = await Promise.all([
        api('/api/projects/' + id(key)),
        routeTab === 'scene' ? refreshServices().catch((error) => notice(error.message, true)) : undefined,
      ]);
      if (sequence !== token) return;
      if (target === 'models' && stage && stage !== 'sprites' && !Object.hasOwn(modelStages, stage))
        history.replaceState(null, '', '#/p/' + id(key) + '/models');
      document.title = sections[routeTab] + ' · ' + p.title + ' · Playable Studio';
      render(p, token, null, true);
      schedule(token);
    } else {
      layout(null, null, page);
      document.title = (page === 'library' ? '资产目录' : '游戏制作平台') + ' · Playable Studio';
      if (page === 'library') {
        main.innerHTML = libraryShell();
        wireLibrary(() => sequence === token);
        return;
      }
      const { projects } = await api('/api/projects');
      if (sequence !== token) return;
      main.innerHTML = creation(projects, services);
      wireCreation(services, (p) => {
        if (sequence === token) location.hash = '/p/' + id(p.id) + '/overview';
      });
    }
  } catch (e) {
    if (sequence !== token) return;
    main.innerHTML =
      '<section class="panel"><h2>工作区读取失败</h2><p class="error-line">' +
      html(e.message) +
      '</p><button class="outline" id="reload">重新读取</button> <a href="#/">返回首页</a></section>';
    $('#reload').onclick = route;
  }
}
$('#studio-logo').innerHTML = icon('cube');
nav.addEventListener('click', (e) => {
  if (e.target.closest('[data-services]')) void checkConnections('服务连接', refreshServices, serviceInfo);
  if (e.target.closest('[data-nav-versions]')) {
    drawers();
    contentUI?.versions?.();
  }
  if (e.target.closest('a')) drawers();
});
$('#header-actions').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-op]');
  if (!b || !project || b.disabled) return;
  const pid = project.id,
    op = b.dataset.op,
    token = sequence;
  if (op === 'start') {
    const pending = pendingSpecTab(pid);
    if (pending) {
      if (routeTab !== pending) location.hash = '/p/' + id(pid) + '/' + pending;
      notice('请先保存或取消正在编辑的规格，再开始制作。', true);
      return;
    }
  }
  b.disabled = true;
  try {
    await api('/api/projects/' + id(pid) + '/' + op, 'POST', {});
    if (token === sequence) {
      await fetchLatest(token, null, true);
      notice(op === 'start' ? '已开始制作，可分别查看模型和地编进度。' : '项目规格已生成。');
    }
  } catch (err) {
    notice(err.message, true);
  } finally {
    b.disabled = false;
  }
});
for (const name of ['chat', 'nav'])
  $('#' + name + '-toggle').onclick = () =>
    drawers(document.body.classList.contains(name + '-open') ? '' : name);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') drawers();
});
$('#close-dialog').onclick = () => $('#viewer').close();
$('#viewer').addEventListener('click', (e) => {
  if (e.target !== $('#viewer')) return;
  const r = e.target.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)
    e.target.close();
});
$('.skip').onclick = (e) => {
  e.preventDefault();
  main.focus();
};
window.addEventListener('hashchange', route);
try {
  await refreshServices();
} catch (e) {
  notice(e.message, true);
}
route();
