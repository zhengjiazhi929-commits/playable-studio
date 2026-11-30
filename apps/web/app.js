import { $, api, html, id, notice } from './ui.js';
import { creation, wireCreation, libraryShell, wireLibrary } from './pages/forms.js';
import { projectHTML, wireProject, tabs } from './pages/project.js';

const main = $('#main-content');
let services = { integrations: {} },
  projects = [],
  sequence = 0,
  current = null,
  projectUI = null,
  polling = 0,
  activeProject = null,
  activeTab = null,
  mutation = 0;
function parts() {
  return (location.hash.slice(1) || '/')
    .split('/')
    .filter(Boolean)
    .map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
}
function nav(list, idActive = '') {
  projects = list;
  const library = parts()[0] === 'library';
  for (const [name, state] of [
    ['projects', !library],
    ['library', library],
  ]) {
    const a = $('#nav-' + name);
    if (state) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  $('#side-projects').innerHTML = projects.length
    ? '<span>最近项目</span>' +
      projects
        .slice(0, 8)
        .map(
          (p) =>
            `<a href="#/p/${id(p.id)}" ${p.id === idActive ? 'aria-current="page"' : ''}>${html(p.title)}</a>`,
        )
        .join('')
    : '';
}
function breadcrumb(label = '') {
  $('#crumb').innerHTML = label
    ? '<a href="#/">工作区</a><i aria-hidden="true">/</i><span>' + html(label) + '</span>'
    : '<span>工作区</span><i aria-hidden="true">/</i><span>游戏制作平台</span>';
}
function showServices() {
  const map = { model: '模型网关', art: '美术服务', engine: '引擎连接' };
  $('#services').innerHTML =
    Object.entries(map)
      .map(([k, n]) => '<div>' + n + '　' + (services.integrations?.[k] ? '已配置' : '未配置') + '</div>')
      .join('') +
    '<div>检索　' +
    html(services.embeddingBackend || (services.integrations?.embedding ? '已配置' : '本地')) +
    '</div>';
}
function dispose() {
  clearTimeout(polling);
  projectUI?.destroy();
  projectUI = null;
}
function schedule(token) {
  clearTimeout(polling);
  if (!current || current.status !== 'running' || activeProject !== current.id) return;
  polling = setTimeout(async () => {
    const before = mutation;
    try {
      const p = await api('/api/projects/' + id(activeProject));
      if (sequence !== token || before !== mutation) return;
      const editing =
        projectUI?.dirty() ||
        $('#viewer').open ||
        (activeTab === 'scene' && document.activeElement?.matches('#transform input, #transform select'));
      const sameScene =
        activeTab === 'scene' &&
        current.status === p.status &&
        JSON.stringify(current.scene) === JSON.stringify(p.scene);
      if (!editing && !sameScene && JSON.stringify(current) !== JSON.stringify(p)) paint(p, activeTab, token);
      else schedule(token);
    } catch (err) {
      if (sequence === token) {
        notice(err.message, true);
        schedule(token);
      }
    }
  }, 950);
}
function paint(p, tab, token, restore) {
  if (sequence !== token) return;
  dispose();
  current = p;
  activeProject = p.id;
  activeTab = tab;
  nav([p, ...projects.filter((x) => x.id !== p.id)], p.id);
  breadcrumb(p.title);
  document.title = p.title + ' · Playable Studio';
  main.innerHTML = projectHTML(p, tab, services);
  projectUI = wireProject(
    p,
    tab,
    services,
    async (updated, carry) => {
      if (sequence !== token) return;
      ++mutation;
      if (!updated?.id) updated = await api('/api/projects/' + id(p.id));
      if (sequence === token) paint(updated, tab, token, carry);
    },
    restore,
  );
  schedule(token);
}
async function route() {
  const token = ++sequence;
  dispose();
  activeProject = null;
  activeTab = null;
  current = null;
  if ($('#viewer').open) $('#viewer').close();
  const [page, key, requestedTab] = parts();
  main.innerHTML = '<div class="busy">正在读取工作区…</div>';
  document.title = '游戏制作平台 · Playable Studio';
  breadcrumb();
  nav(projects);
  try {
    const listPromise = api('/api/projects');
    const dataPromise = page === 'p' && key ? api('/api/projects/' + id(key)) : Promise.resolve(null);
    const [list, data] = await Promise.all([listPromise, dataPromise]);
    if (token !== sequence) return;
    nav(list.projects || [], key);
    if (page === 'p' && data) paint(data, Object.hasOwn(tabs, requestedTab) ? requestedTab : 'flow', token);
    else if (page === 'library') {
      breadcrumb('资产目录');
      document.title = '资产目录 · Playable Studio';
      main.innerHTML = libraryShell();
      wireLibrary(() => sequence === token);
    } else {
      main.innerHTML = creation(projects, services);
      wireCreation(services, async (p) => {
        location.hash = '/p/' + id(p.id) + '/flow';
      });
    }
  } catch (err) {
    if (token !== sequence) return;
    main.innerHTML = `<section class="panel"><h2>工作区读取失败</h2><p class="error-line">${html(err.message)}</p><button class="outline" id="reload">重新读取</button></section>`;
    $('#reload').onclick = route;
  }
}
$('#close-dialog').onclick = () => $('#viewer').close();
$('#viewer').addEventListener('click', (event) => {
  if (event.target === $('#viewer')) {
    const rect = event.target.getBoundingClientRect();
    if (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    )
      event.target.close();
  }
});
window.addEventListener('hashchange', route);
document.querySelector('.skip').addEventListener('click', (event) => {
  event.preventDefault();
  main.focus();
});
try {
  services = await api('/api/status');
} catch (err) {
  notice(err.message, true);
}
showServices();
route();
