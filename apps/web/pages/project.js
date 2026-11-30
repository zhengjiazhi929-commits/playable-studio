import {
  $,
  api,
  html,
  id,
  url,
  at,
  pill,
  modeName,
  showDialog,
  closeDialog,
  notice,
  errorBox,
} from '../ui.js';

const tabs = { flow: '生产流程', logs: '运行记录' };
const path = (p) => '/api/projects/' + id(p.id);
const route = (p, tab) => '#/p/' + id(p.id) + '/' + tab;
const roles = [
  ['main', '制作规划 Agent', '整理需求与项目资产'],
  ['art', '3D 模型 Agent', '制作模型与材质'],
  ['scene', '地编 Agent', '搭建布局与替换占位'],
];
function actions(p, tab) {
  if (p.status === 'draft') return '';
  if (p.status === 'review' && tab !== 'scene')
    return `<a class="btn" href="${route(p, 'scene')}">检查美术场景</a>`;
  if (p.status === 'complete') return `<a class="btn" href="${path(p)}/export" download>下载美术包</a>`;
  return '';
}
function taskRow(task) {
  const retry = ['failed', 'blocked'].includes(task.status) && task.key !== 'match';
  return `<div class="task"><div class="row"><span class="task-name">${html(task.label)}</span>${pill(task.status)}</div>${task.attempt ? '<span class="tiny">执行 ' + html(task.attempt) + ' 次</span>' : ''}${task.error ? '<p class="error-line">' + html(task.error) + '</p>' : ''}
    <div class="buttonset"><button class="ghost" data-context="${html(task.key)}">查看输入</button>${retry ? '<button class="outline" data-retry="' + html(task.key) + '">重试任务</button>' : ''}${retry && task.role === 'art' && task.assetKey ? '<button class="ghost" data-replace="' + html(task.assetKey) + '">选择人工模型</button>' : ''}</div></div>`;
}
function matches(p) {
  const pending = (p.spec?.assets || []).filter((a) => a.match?.status === 'review');
  if (!pending.length) return '';
  return `<section class="panel"><h2>确认资产匹配</h2>${pending.map((a) => `<div class="match"><h3>${html(a.name)}</h3><div class="buttonset">${(a.match.candidates || []).map((c) => `<button class="outline" data-match="${html(a.id)}" data-candidate="${html(c.id)}" data-version="${html(c.version)}">复用 ${html(c.name)}${Number.isFinite(c.score) ? ' · ' + Math.round(c.score * 100) + '%' : ''}</button>`).join('')}<button class="ghost" data-new-model="${html(a.id)}">确认新做</button></div></div>`).join('')}</section>`;
}
function workflow(p) {
  return `<div class="stack">${matches(p)}<div class="agents">${roles
    .map(([role, name, desc]) => {
      const tasks = (p.tasks || []).filter((t) => t.role === role);
      return `<section class="agent"><h2>${name}</h2><p class="note">${desc}</p>${tasks.map(taskRow).join('') || '<p class="empty">等待分派任务</p>'}</section>`;
    })
    .join(
      '',
    )}</div><div class="reserved">${pill('reserved')}<strong>玩法开发 Agent</strong><span>后续接入</span></div></div>`;
}
function artifactList(p) {
  const list = p.artifacts || [];
  return list.length
    ? `<ul class="items">${list
        .map((a) => {
          const src = url(a.url),
            isImage = /\.(png|jpe?g|webp|svg)$/i.test(new URL(src || location.origin).pathname);
          return `<li class="item"><div class="artifact">${isImage && src ? '<img loading="lazy" src="' + html(src) + '" alt="">' : '<span class="thumb">' + html(a.kind || '文件') + '</span>'}<div><h3>${html(a.label || a.id)}</h3><p>${html([a.kind, a.assetKey].filter(Boolean).join(' · '))}</p></div></div>${src ? '<a class="link-action" href="' + html(src) + '" target="_blank" rel="noopener">打开</a>' : ''}</li>`;
        })
        .join('')}</ul>`
    : '<p class="empty">生产过程中生成的文件将显示在这里。</p>';
}
function logs(p) {
  const events = [...(p.events || [])].reverse();
  return `<section class="panel"><div class="section-head"><h2>执行与修复记录</h2><span class="count">${events.length} 条记录</span></div>${events.length ? '<ol class="events">' + events.map((e) => `<li class="event"><time>${html(at(e.time, true))}</time><div>${html(e.message)}<div class="tiny">${html(e.kind)}</div></div></li>`).join('') + '</ol>' : '<p class="empty">启动生产后将在这里记录工具调用、检查与返修。</p>'}</section>`;
}
export function projectHTML(p, tab) {
  const content =
    tab === 'logs'
      ? logs(p) + '<section class="panel log-artifacts"><h2>产物文件</h2>' + artifactList(p) + '</section>'
      : workflow(p);
  return `<header class="page-head"><div><h1>${html(tabs[tab] || '生产流程')}</h1><div class="project-state">${pill(p.status)}<span class="mode-text">${modeName(p.mode)}</span></div></div><div class="buttonset">${actions(p, tab)}</div></header>${content}`;
}
function jsonDialog(title, obj) {
  showDialog(title, '<pre class="manifest">' + html(JSON.stringify(obj, null, 2)) + '</pre>');
}
export function wireProject(p, refresh) {
  const main = $('#main-content');
  let active = true;
  async function send(button, endpoint, body, method = 'POST') {
    button.disabled = true;
    try {
      const updated = await api(path(p) + endpoint, method, body);
      await refresh(updated);
      return true;
    } catch (err) {
      notice(err.message, true);
      return false;
    } finally {
      button.disabled = false;
    }
  }
  main.querySelectorAll('[data-context]').forEach((btn) => {
    btn.onclick = async () => {
      try {
        const ctx = await api(path(p) + '/context/' + id(btn.dataset.context));
        if (active) jsonDialog('任务输入', ctx);
      } catch (err) {
        notice(err.message, true);
      }
    };
  });
  main.querySelectorAll('[data-retry]').forEach((btn) => {
    btn.onclick = () => send(btn, '/retry', { taskKey: btn.dataset.retry });
  });
  main.querySelectorAll('[data-replace]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const catalog = await api('/api/library?q=');
        if (!active) return;
        const uploaded = (catalog.assets || []).filter((a) => a.source === 'upload');
        const options = uploaded
          .map(
            (a, i) =>
              '<option value="' +
              i +
              '">' +
              html(a.name) +
              ' · ' +
              html(a.version) +
              (a.styleVersion ? ' · ' + html(a.styleVersion) : '') +
              '</option>',
          )
          .join('');
        showDialog(
          '以人工模型替换',
          '<form id="replacement" class="form-stack"><p>选择已上传的模型，系统将按本次规格重新检查组件。</p>' +
            (options
              ? '<label class="field">目录模型<select name="asset">' + options + '</select></label>'
              : '<p class="empty">目录里还没有人工上传的模型。</p>') +
            '<p class="error-line" data-error role="alert" hidden></p><div class="buttonset">' +
            (options ? '<button class="btn" type="submit">检查并使用</button>' : '') +
            '<a class="outline" href="#/library">前往资产目录</a></div></form>',
        );
        const form = $('#replacement');
        form.onsubmit = async (e) => {
          e.preventDefault();
          const asset = uploaded[Number(form.elements.asset.value)];
          if (!asset) return;
          const submit = $('button[type=submit]', form);
          submit.disabled = true;
          try {
            const updated = await api(path(p) + '/replacement', 'POST', {
              assetKey: btn.dataset.replace,
              assetId: asset.id,
              version: asset.version,
            });
            closeDialog();
            await refresh(updated);
            notice('已提交人工模型');
          } catch (err) {
            errorBox(form, err.message);
          } finally {
            submit.disabled = false;
          }
        };
      } catch (err) {
        notice(err.message, true);
      } finally {
        btn.disabled = false;
      }
    };
  });
  main.querySelectorAll('[data-match]').forEach((btn) => {
    btn.onclick = () => {
      const asset = p.spec.assets.find((a) => a.id === btn.dataset.match);
      const candidate = asset?.match.candidates.find(
        (c) => c.id === btn.dataset.candidate && String(c.version) === btn.dataset.version,
      );
      if (candidate)
        send(btn, '/matches', { assetKey: asset.id, assetId: candidate.id, version: candidate.version });
    };
  });
  main.querySelectorAll('[data-new-model]').forEach((btn) => {
    btn.onclick = () => send(btn, '/matches', { assetKey: btn.dataset.newModel, newModel: true });
  });
  return {
    destroy() {
      active = false;
    },
  };
}
