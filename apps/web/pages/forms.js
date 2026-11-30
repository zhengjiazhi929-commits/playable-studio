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
} from '../ui.js';

const example = {
  title: '烘焙厨房',
  brief: '做一个烘焙厨房，柜台旁放一台烤箱，炉门可独立打开。场景采用暖色，镜头能看清烤箱和操作台。',
};
export function creation(projects) {
  const rows = projects
    .map(
      (p) =>
        `<a class="project-row" href="#/p/${id(p.id)}"><strong>${html(p.title)}</strong>${pill(p.status)}<time class="meta">${html(at(p.updatedAt))}</time><span class="arrow" aria-hidden="true">↗</span></a>`,
    )
    .join('');
  return `<header class="page-head"><div><h1>游戏制作平台</h1><p class="sub">从策划需求单开始，制作 3D 资产与可编辑场景。</p></div></header>
    <div class="create-grid"><section class="form-card"><h2>新建美术项目</h2><form id="create" class="form-stack">
    <label class="field">项目名称<input name="title" type="text" required placeholder="例如：烘焙厨房" maxlength="120"></label>
    <label class="field">策划需求单<textarea name="brief" required placeholder="描述场景、所需物件和摆放关系，也可以直接粘贴需求单。"></textarea></label>
    <label class="field brief-upload">读取需求文件<input type="file" name="briefFile" accept=".docx,.md,.txt,text/plain,text/markdown,application/vnd.openxmlformats-officedocument.wordprocessingml.document"><span class="field-help">DOCX / TXT / MD</span></label>
    <div class="field"><span id="mode-title">运行方式</span><div class="modes" role="radiogroup" aria-labelledby="mode-title"><label><input type="radio" name="mode" value="local" checked>本地样例</label><label><input type="radio" name="mode" value="connected">公司服务</label></div><p class="field-help" id="mode-help"></p></div>
    <details class="disclosure" id="reference"><summary>项目风格与参考图</summary><div class="form-stack"><label class="field">风格版本<input name="styleVersion" type="text" placeholder="填写已确认的公司美术规范版本"></label><label class="field">补充风格规则<textarea name="styleRules" placeholder="可粘贴公司的配色、材质或造型规则" rows="2"></textarea></label><label class="field">风格参考图<input type="file" name="reference" accept="image/png,image/jpeg"><span class="field-help">支持 PNG 和 JPEG</span></label></div></details>
    <p class="error-line" data-error role="alert" hidden></p><div><button class="btn" type="submit">创建项目</button></div></form></section>
    <aside class="sample"><figure><img src="/assets/bakery-study.jpg" alt="橙色烤箱与木质操作台组成的烘焙厨房示意"><figcaption><h2>烘焙厨房 · 需求示例</h2><p>概念图展示厨房的预期氛围。填入需求可试跑模型复用与场景搭建。</p><button type="button" class="ghost" id="sample">填入示例需求 ↗</button></figcaption></figure></aside></div>
    <section class="recent"><div class="section-head"><h2>最近项目</h2><span class="count">${projects.length} 个项目</span></div><div class="project-list">${rows || '<p class="empty">创建的项目会出现在这里。</p>'}</div></section>`;
}
export function wireCreation(status, onCreated) {
  const form = $('#create');
  function syncMode() {
    const connected = form.elements.mode.value === 'connected';
    form.elements.reference.required = connected;
    form.elements.styleVersion.required = connected;
    if (connected) $('#reference').open = true;
    const configured = status.integrations?.model && status.integrations?.art;
    $('#mode-help').textContent = connected
      ? '使用公司模型和美术服务，需要提供项目参考图及风格版本。' + (configured ? '' : '当前有服务尚未配置。')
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
    submit.disabled = true;
    try {
      const data = {
        title: form.elements.title.value.trim(),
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
      await onCreated(created);
    } catch (err) {
      errorBox(form, err.message);
    } finally {
      submit.disabled = false;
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
