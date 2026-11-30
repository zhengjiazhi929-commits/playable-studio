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
  readFile,
  errorBox,
} from '../ui.js';
import { sceneViewport } from './scene-view.js';

export const tabs = { flow: '生产流程', assets: '需求与资产', scene: '场景与验收', logs: '运行记录' };
const path = (p) => '/api/projects/' + id(p.id);
const route = (p, tab) => '#/p/' + id(p.id) + '/' + tab;
const roles = [
  ['main', '主 Agent', '解析需求、检索与分派'],
  ['art', '3D 模型 Agent', '制作模型与材质'],
  ['scene', '地编 Agent', '搭建布局与替换占位'],
];
function actions(p, tab) {
  if (p.status === 'draft') return '<button data-act="start" class="btn">启动生产</button>';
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
function assets(p) {
  const items = p.spec?.assets || [];
  const matchLabels = {
    review: '待确认',
    reuse: '复用',
    matched: '复用',
    reused: '复用',
    new: '新做',
    generate: '新做',
    missing: '新做',
    pending: '待检索',
  };
  return `<div class="two-col"><div class="stack"><section class="panel"><h2>原始需求</h2><p class="project-brief">${html(p.brief)}</p></section><section class="panel"><div class="section-head"><h2>结构化需求</h2></div>${p.spec ? '<p class="project-brief">' + html(p.spec.summary) + '</p><button class="ghost" data-spec>查看完整规格 ↗</button>' : '<p class="empty">主 Agent 解析后生成。</p>'}
    <ul class="items">${items.map((a) => `<li class="item"><div><h3>${html(a.name)}</h3><p>${html([a.kind, ...(a.parts || []).map((q) => (typeof q === 'string' ? q : q.name))].filter(Boolean).join(' / '))}</p></div><span class="pill">${html(matchLabels[a.match?.status] || a.match?.status || '待检索')}</span></li>`).join('')}</ul></section>${matches(p)}</div>
    <div class="stack"><section class="panel"><h2>风格参考</h2><p class="note">${html(p.styleVersion || '项目默认')}</p><ul class="items">${(p.references || []).map((r) => `<li class="item"><div class="artifact">${url(r.url) ? '<img src="' + html(url(r.url)) + '" alt="">' : ''}<span>${html(r.name)}</span></div>${url(r.url) ? '<a class="link-action" href="' + html(url(r.url)) + '" target="_blank" rel="noopener">查看</a>' : ''}</li>`).join('')}</ul></section><section class="panel"><div class="section-head"><h2>产物文件</h2><span class="count">${(p.artifacts || []).length}</span></div>${artifactList(p)}</section></div></div>`;
}
function logs(p) {
  const events = [...(p.events || [])].reverse();
  return `<section class="panel"><div class="section-head"><h2>执行与修复记录</h2><span class="count">${events.length} 条记录</span></div>${events.length ? '<ol class="events">' + events.map((e) => `<li class="event"><time>${html(at(e.time, true))}</time><div>${html(e.message)}<div class="tiny">${html(e.kind)}</div></div></li>`).join('') + '</ol>' : '<p class="empty">启动生产后将在这里记录工具调用、检查与返修。</p>'}</section>`;
}
function scenePanel(p, status) {
  const scene = p.scene;
  if (!scene)
    return `<section class="panel"><h2>场景预览</h2><div class="empty graph">地编生成场景后，可在这里查看布局和调整物件位置。<a href="${route(p, 'flow')}" class="link-action">查看生产流程</a></div></section>`;
  const objects = scene.objects || [];
  const isReview = ['review', 'complete'].includes(p.status);
  const witness = p.witness;
  const evidence =
    witness?.version === scene.version && url(witness.url)
      ? '<a class="link-action" href="' +
        html(url(witness.url)) +
        '" target="_blank" rel="noopener">查看验收截图 · ' +
        (witness.source === 'upload' ? '人工上传' : 'WebGL 场景镜头') +
        '</a>'
      : '';
  return `<div class="stack"><section><div class="section-head"><h2>场景预览</h2><div class="buttonset">${scene.camera ? '<button class="ghost" data-reset-camera>回到场景镜头</button>' : ''}<span class="meta">场景 v${html(scene.version)} · ${objects.length} 个物件</span></div></div>
   <div class="scene-layout"><div id="viewport" class="scene-preview"></div><form id="transform" class="scene-side"><h2>物件位置</h2><label class="field">场景物件<select name="object">${objects.map((o) => `<option value="${html(o.id)}">${html(o.name)} · ${html(o.id)}</option>`).join('')}</select></label>
   <div class="axes"><label class="field">X 位置<input type="number" step="any" name="x" required></label><label class="field">Z 位置<input type="number" step="any" name="z" required></label></div><label class="field">旋转（度）<input type="number" step="any" name="rotation" required></label><span class="note" id="edit-hint"></span><button class="outline" type="submit" disabled>保存位置</button><p class="error-line" data-error role="alert" hidden></p></form></div></section>
   ${isReview ? `<section class="panel"><div class="section-head"><h2>美术验收</h2>${pill(p.status)}</div><p class="note">核对模型外观、组件、材质与场景摆放。确认时会按场景镜头保存验收截图。</p><div class="buttonset review-actions"><a href="${path(p)}/export" class="outline" download>${p.status === 'complete' ? '下载已验收场景' : '下载待验收场景'}</a>${p.status === 'review' ? '<button class="btn" data-review>确认美术</button>' : ''}${status.integrations?.engine ? '<button class="outline" data-engine>同步到引擎</button>' : ''}${evidence}</div></section>` : ''}</div>`;
}
export function projectHTML(p, tab, status) {
  const render = { flow: workflow, assets, scene: scenePanel, logs }[tab] || workflow;
  return `<header class="page-head"><div><h1>${html(p.title)}</h1><div class="project-state">${pill(p.status)}<span class="mode-text">${modeName(p.mode)}</span></div></div><div class="buttonset">${actions(p, tab)}</div></header><nav class="tabs" aria-label="项目视图">${Object.entries(
    tabs,
  )
    .map(
      ([k, name]) =>
        `<a class="tab" href="${route(p, k)}" ${k === tab ? 'aria-current="page"' : ''}>${name}</a>`,
    )
    .join('')}</nav>${render(p, status)}`;
}
function jsonDialog(title, obj) {
  showDialog(title, '<pre class="manifest">' + html(JSON.stringify(obj, null, 2)) + '</pre>');
}
export function wireProject(p, tab, status, refresh, restore) {
  const main = $('#main-content');
  let view = null,
    dirty = false;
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
        jsonDialog('任务输入', await api(path(p) + '/context/' + id(btn.dataset.context)));
      } catch (err) {
        notice(err.message, true);
      }
    };
  });
  const spec = $('[data-spec]');
  if (spec) spec.onclick = () => jsonDialog('结构化游戏规格', p.spec);
  const start = $('[data-act=start]');
  if (start) start.onclick = () => send(start, '/start', {});
  main.querySelectorAll('[data-retry]').forEach((btn) => {
    btn.onclick = () => send(btn, '/retry', { taskKey: btn.dataset.retry });
  });
  main.querySelectorAll('[data-replace]').forEach((btn) => {
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        const catalog = await api('/api/library?q=');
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
  if (tab === 'scene' && p.scene) {
    const form = $('#transform'),
      fields = form.elements,
      objects = p.scene.objects || [];
    const draft = new Map(),
      dirtyIds = new Set();
    const save = $('button[type=submit]', form);
    const editable = ['running', 'attention', 'review', 'complete'].includes(p.status);
    function select(key) {
      const original = objects.find((o) => o.id === key);
      if (!original) return;
      fields.object.value = key;
      const value = draft.get(key) || original;
      for (const prop of ['x', 'z', 'rotation']) fields[prop].value = value[prop] ?? 0;
      view?.select(key);
    }
    view = sceneViewport($('#viewport'), p.scene, select);
    const reset = $('[data-reset-camera]');
    if (reset)
      reset.onclick = () => {
        if (!view.resetCamera()) notice('当前无法使用三维镜头');
      };
    if (objects.length) select(objects[0].id);
    for (const name of ['x', 'z', 'rotation']) fields[name].disabled = !editable || !objects.length;
    const hint = $('#edit-hint');
    hint.textContent = editable ? '改动可在预览中核对，保存后生成新版本。' : '当前版本仅供查看。';
    function track() {
      const original = objects.find((o) => o.id === fields.object.value);
      if (!original || !editable) return;
      const value = { id: original.id };
      for (const name of ['x', 'z', 'rotation']) {
        const v = fields[name].valueAsNumber;
        if (!Number.isFinite(v)) {
          save.disabled = true;
          return;
        }
        value[name] = v;
      }
      if (['x', 'z', 'rotation'].some((k) => value[k] !== Number(original[k] ?? 0))) {
        draft.set(value.id, value);
        dirtyIds.add(value.id);
      } else {
        draft.delete(value.id);
        dirtyIds.delete(value.id);
      }
      dirty = dirtyIds.size > 0;
      save.disabled = !dirty;
      view.move(value);
      const approval = $('[data-review]');
      if (approval) approval.disabled = dirty;
    }
    fields.object.onchange = () => select(fields.object.value);
    for (const name of ['x', 'z', 'rotation']) fields[name].oninput = track;
    if (restore?.length) {
      for (const value of restore) {
        if (!objects.some((o) => o.id === value.id)) continue;
        select(value.id);
        for (const name of ['x', 'z', 'rotation']) fields[name].value = value[name];
        track();
      }
      notice('已载入最新版本。请核对保留的坐标后保存。');
    }
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (!dirty || !editable) return;
      save.disabled = true;
      try {
        const updated = await api(path(p) + '/scene', 'PATCH', {
          version: p.scene.version,
          changes: [...draft.values()],
        });
        dirty = false;
        await refresh(updated);
        notice('已保存场景新版本');
      } catch (err) {
        errorBox(form, err.message);
        save.disabled = false;
        if (err.status === 409 && !form.querySelector('[data-rebase]')) {
          const button = document.createElement('button');
          button.className = 'outline';
          button.type = 'button';
          button.dataset.rebase = '';
          button.textContent = '载入最新版本并核对改动';
          button.onclick = async () => {
            button.disabled = true;
            try {
              const latest = await api(path(p));
              await refresh(latest, [...draft.values()]);
            } catch (e) {
              errorBox(form, e.message);
              button.disabled = false;
            }
          };
          form.append(button);
        }
      }
    };
    const approval = $('[data-review]');
    if (approval)
      approval.onclick = () => {
        const capture = view.capture();
        showDialog(
          '确认当前版本的美术',
          `<form id="review-form" class="form-stack"><p>核对场景 v${html(p.scene.version)} 的模型、材质与布局。</p>${capture ? '<img alt="本次验收的当前三维预览" src="' + html(capture) + '">' : '<p class="warning-box">当前无法截取完整的三维预览。请下载场景复核，再上传该版本的截图。</p><label class="field">验收截图<input type="file" name="image" accept="image/png,image/jpeg,image/webp" required></label>'}<p class="error-line" role="alert" data-error hidden></p><div class="buttonset"><button class="btn" type="submit">提交截图并确认</button><button class="ghost" data-cancel type="button">返回检查</button></div></form>`,
        );
        const review = $('#review-form');
        $('[data-cancel]', review).onclick = closeDialog;
        review.onsubmit = async (e) => {
          e.preventDefault();
          const btn = $('button[type=submit]', review);
          btn.disabled = true;
          try {
            const image = capture
              ? { name: 'scene-v' + p.scene.version + '.png', dataUrl: capture }
              : await readFile(review.elements.image.files[0]);
            await api(path(p) + '/witness', 'POST', {
              version: p.scene.version,
              source: capture ? 'webgl' : 'upload',
              image,
            });
            const updated = await api(path(p) + '/approve', 'POST', { version: p.scene.version });
            closeDialog();
            await refresh(updated);
            notice('当前版本已通过美术验收');
          } catch (err) {
            errorBox(review, err.message);
          } finally {
            btn.disabled = false;
          }
        };
      };
    const engine = $('[data-engine]');
    if (engine)
      engine.onclick = async () => {
        if (await send(engine, '/engine-sync', { version: p.scene.version })) notice('已提交场景同步');
      };
  }
  return {
    destroy() {
      view?.destroy();
    },
    dirty: () => dirty,
  };
}
