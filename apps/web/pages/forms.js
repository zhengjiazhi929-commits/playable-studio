import { icon } from '../icons.js';
import {
  $,
  html,
  id,
  pill,
  at,
  url,
  api,
  readFile,
  errorBox,
  tokens,
  showDialog,
  closeDialog,
  notice,
} from '../ui.js';

const example = {
  title: '烘焙厨房',
  brief:
    '做一个烘焙厨房试玩。玩家点击柜台取面团，放入烤箱，烤好后放到展示架。柜台在左，烤箱在右，炉门能单独打开。画面用暖色，镜头能看清炉门和操作台。',
};
export function creation(projects, { publicDemo = false } = {}) {
  const rows = projects
    .map(
      (p) =>
        `<a class="home-project" href="#/p/${id(p.id)}/overview"><span class="project-folder">${icon('folder')}</span><span class="project-name"><strong>${html(p.title)}</strong><small>${html(at(p.updatedAt))}</small></span>${pill(p.status)}${icon('chev')}</a>`,
    )
    .join('');
  return `<div class="home-page"><header class="home-intro"><h1>游戏制作工作台</h1><p>${publicDemo ? '这是你的独立体验空间。用当前浏览器再次打开此链接，可以继续编辑自己的项目。' : '从一份游戏需求开始，和团队一起制作 3D 模型与场景。'}</p></header>
    <div class="home-new"><form id="create" class="create-composer">
      <label class="compose-title" for="brief-text">想做一个什么游戏？</label>
      <textarea id="brief-text" name="brief" required placeholder="描述玩家要做什么、场景里有什么，或粘贴一份策划需求单…" rows="5"></textarea>
      <div class="compose-tools"><label class="attach-brief">${icon('file')}导入需求单<input type="file" name="briefFile" accept=".docx,.md,.txt,text/plain,text/markdown"></label><span id="brief-filename"></span></div>
      <div class="project-options"><label>项目名称<input type="text" name="title" maxlength="120" placeholder="可选，默认从需求提取"></label><label>目标引擎<select name="engine"><option value="cocos">Cocos Creator</option><option value="unity">Unity</option></select></label></div>
      <details id="reference" class="home-settings"><summary>运行方式与风格参考</summary><div class="form-stack"><div class="modes" role="radiogroup" aria-label="运行方式"><label><input type="radio" name="mode" value="local" checked>本地样例</label><label><input type="radio" name="mode" value="connected" ${publicDemo ? 'disabled' : ''}>公司服务</label></div><p class="field-help" id="mode-help"></p>
      <label class="field">风格版本<input name="styleVersion" type="text" placeholder="例如，公司美术规范版本"></label><label class="field">补充风格规则<textarea name="styleRules" rows="2"></textarea></label><label class="field">风格参考图<input type="file" name="reference" accept="image/png,image/jpeg"></label></div></details>
      <p class="error-line" data-error role="alert" hidden></p><footer><small>先核对项目规格，再开始制作</small><button type="submit" class="btn">生成项目规格 ${icon('arrow')}</button></footer></form>
      <aside class="home-example"><img src="/assets/bakery-study.jpg" alt="暖色烘焙厨房里的烤箱与操作台"><div><small>需求示例</small><h2>烘焙厨房</h2><p>从取面团、烘烤到上架，用一间小厨房走一遍制作流程。</p><button type="button" id="sample">填入示例需求 ${icon('arrow')}</button></div></aside></div>
      <section class="home-recent"><header><h2>继续已有项目</h2><span>${projects.length} 个项目</span></header>${rows || '<div class="home-empty">还没有项目。提交上面的需求后，可以在这里继续。</div>'}</section></div>`;
}
export function wireCreation(status, onCreated) {
  const form = $('#create');
  function syncMode() {
    const connected = form.elements.mode.value === 'connected';
    form.elements.reference.required = connected;
    form.elements.styleVersion.required = connected;
    if (connected) $('#reference').open = true;
    const configured = status.modelStages ? Object.values(status.modelStages).every(Boolean) : status.integrations?.model && status.integrations?.art;
    $('#mode-help').textContent = connected
      ? '使用公司服务时，请提供项目参考图和风格版本。' + (configured ? '' : '可在「服务连接 → 模型设置」配置各环节。')
      : '使用本地规则与程序化素材验证流程，样例自带参考风格。';
  }
  form.elements.briefFile.addEventListener('change', async () => {
    const file = form.elements.briefFile.files[0];
    if (!file) return;
    const submit = $('button[type=submit]', form);
    submit.disabled = true;
    try {
      const content = /\.docx$/i.test(file.name)
        ? (await api('/api/brief-text', 'POST', { file: await readFile(file) })).text
        : await file.text();
      if (form.elements.briefFile.files[0] !== file) return;
      form.elements.brief.value = content;
      $('#brief-filename').textContent = file.name;
      if (!form.elements.title.value.trim())
        form.elements.title.value = file.name.replace(/\.(docx|md|txt)$/i, '');
    } catch (err) {
      errorBox(form, err.message);
    } finally {
      if (form.elements.briefFile.files[0] === file) submit.disabled = false;
    }
  });
  form.elements.mode.forEach((el) => el.addEventListener('change', syncMode));
  syncMode();
  $('#sample').onclick = () => {
    form.elements.title.value = example.title;
    form.elements.brief.value = example.brief;
    form.elements.brief.focus();
  };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submit = $('button[type=submit]', form);
    if (submit.disabled) return;
    submit.disabled = true;
    submit.textContent = '正在生成规格…';
    try {
      const data = {
        title:
          form.elements.title.value.trim() ||
          form.elements.brief.value
            .trim()
            .split(/[。！？\n]/u)[0]
            .slice(0, 24) ||
          '新项目',
        engine: form.elements.engine.value,
        brief: form.elements.brief.value.trim(),
        mode: form.elements.mode.value,
      };
      if (!data.title || !data.brief) throw new Error('请填写项目名称和需求单。');
      const version = form.elements.styleVersion.value.trim();
      if (version) data.styleVersion = version;
      if (form.elements.styleRules.value.trim()) data.styleRules = form.elements.styleRules.value.trim();
      const file = form.elements.reference.files[0];
      if (file) data.reference = await readFile(file);
      const created = await api('/api/projects', 'POST', data);
      try {
        await api('/api/projects/' + id(created.id) + '/plan', 'POST', {});
      } catch (err) {
        // The project already exists. Open the draft so a retry keeps the same ID.
        notice('项目已保存，规格生成失败：' + err.message, true);
      }
      await onCreated(created);
    } catch (err) {
      errorBox(form, err.message);
    } finally {
      submit.disabled = false;
      submit.textContent = '生成项目规格';
    }
  });
}
export function libraryShell() {
  return `<header class="page-head"><div><h1>资产目录</h1><p class="sub">检索已有 3D 模型，供项目引用和场景替换。</p></div><button class="btn" id="add-asset">导入模型</button></header>
    <div class="library-tools"><form class="search-form" id="search"><input type="search" name="q" placeholder="搜索名称、用途或风格" aria-label="搜索模型"><button type="submit" class="outline">检索</button></form><span class="note" id="method"></span></div><div id="assets" class="asset-grid" aria-live="polite">读取中…</div>`;
}
export function wireLibrary(active) {
  let seq = 0;
  async function search() {
    const n = ++seq;
    const q = $('#search').elements.q.value.trim();
    try {
      const result = await api('/api/library?q=' + id(q));
      if (!active() || n !== seq) return;
      const rows = result.assets || [];
      $('#method').textContent = [rows.length + ' 个结果', result.method].filter(Boolean).join(' · ');
      $('#assets').innerHTML =
        rows
          .map((a) => {
            const link = url(a.url || a.modelUrl);
            return `<article class="library-card"><div class="row"><span class="thumb">GLB</span><span class="meta">${html(a.version || '')}</span></div><h3>${html(a.name)}</h3><p class="asset-tags">${html([a.kind, ...(a.tags || [])].filter(Boolean).join(' / '))}</p>${a.parts?.length ? '<p class="note">组件　' + html(a.parts.join('、')) + '</p>' : ''}${link ? '<a class="link-action" href="' + html(link) + '" download>下载模型</a>' : ''}</article>`;
          })
          .join('') || '<p class="empty">没有找到匹配的模型。</p>';
    } catch (err) {
      if (active() && n === seq) $('#assets').textContent = err.message;
    }
  }
  $('#search').onsubmit = (e) => {
    e.preventDefault();
    search();
  };
  $('#add-asset').onclick = () => {
    showDialog(
      '导入 3D 模型',
      `<form id="import-asset" class="form-stack"><label class="field">模型名称<input type="text" name="name" required></label><label class="field">类别<input name="kind" type="text" required placeholder="例如：家具"></label><label class="field">标签<input name="tags" type="text" placeholder="例如：厨房、暖色"></label><label class="field">风格版本<input name="styleVersion" type="text" placeholder="用于匹配公司项目的风格版本（选填）"></label><label class="field">独立组件<input name="parts" type="text" placeholder="例如：炉门、炉体，以逗号分隔"></label><label class="field">模型文件（GLB）<input type="file" name="file" accept=".glb,model/gltf-binary" required></label><p class="error-line" data-error role="alert" hidden></p><div><button class="btn" type="submit">导入目录</button></div></form>`,
    );
    const form = $('#import-asset');
    form.onsubmit = async (e) => {
      e.preventDefault();
      const submit = $('button', form);
      submit.disabled = true;
      try {
        const fields = form.elements;
        await api('/api/library', 'POST', {
          name: fields.name.value.trim(),
          kind: fields.kind.value.trim(),
          tags: tokens(fields.tags.value),
          ...(fields.styleVersion.value.trim() ? { styleVersion: fields.styleVersion.value.trim() } : {}),
          parts: tokens(fields.parts.value),
          file: await readFile(fields.file.files[0]),
        });
        closeDialog();
        await search();
      } catch (err) {
        errorBox(form, err.message);
      } finally {
        submit.disabled = false;
      }
    };
  };
  search();
}
