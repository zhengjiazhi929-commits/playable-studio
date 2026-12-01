import { $, api, closeDialog, errorBox, html, id, notice, readFile, showDialog, url } from '../ui.js';

function spriteCard(sprite) {
  const versions = sprite.versions, current = versions.at(-1);
  const name = html(sprite.name), src = html(url(current.url));
  const options = versions.toReversed().map(v =>
    `<option value="${v.version}">v${v.version} · ${v.width} × ${v.height} px</option>`).join('');
  return `<article class="mw-gallery-card" data-sprite="${html(sprite.id)}">
    <a class="mw-gallery-image sprite-preview" href="${src}" target="_blank" rel="noopener" aria-label="打开${name}原图"><img src="${src}" loading="lazy" alt="${name}"></a>
    <div class="mw-gallery-caption"><strong>${name}</strong></div>
    <footer><select aria-label="${name}的版本和尺寸">${options}</select><a class="mw-text" data-download href="${src}" download="${name}.png">下载</a></footer>
  </article>`;
}

export function spritesHTML(p) {
  const groups = new Map();
  for (const sprite of p.gameSprites || []) {
    if (!groups.has(sprite.category)) groups.set(sprite.category, []);
    groups.get(sprite.category).push(sprite);
  }
  const sections = Array.from(groups, ([category, items]) =>
    `<section><header class="mw-gallery-head"><h2>${html(category)} <small>${items.length} 张</small></h2></header>
      <div class="mw-gallery">${items.map(spriteCard).join('')}</div></section>`).join('');
  return `<section class="model-workspace" data-sprites>
    <div class="mw-path"><a href="#/p/${id(p.id)}/models/concept">2D 概念图</a><span>/</span>2D 游戏素材</div>
    <header class="mw-heading"><div><h1>2D 游戏素材</h1><p>按分类查看项目的游戏图片，点击缩略图可打开原图。</p></div><button class="mw-btn mw-primary" type="button" data-sprite-upload>上传 PNG 素材</button></header>
    ${sections || '<div class="mw-empty">还没有 2D 游戏素材。</div>'}</section>`;
}

export function wireSprites(p, refresh) {
  const host = $('[data-sprites]');
  host.onchange = event => {
    const card = event.target.closest('[data-sprite]');
    if (!card || !event.target.matches('select')) return;
    const sprite = p.gameSprites.find(item => item.id === card.dataset.sprite);
    const version = sprite.versions.find(item => item.version === Number(event.target.value));
    const src = url(version.url);
    $('img', card).src = $('.sprite-preview', card).href = $('[data-download]', card).href = src;
  };
  $('[data-sprite-upload]', host).onclick = () => {
    const categories = [...new Set((p.gameSprites || []).map(item => item.category))];
    showDialog('上传 2D 游戏素材', `<form class="mw-dialog" data-sprite-form><div class="mw-form-fields">
      <label>素材分类<input name="category" list="sprite-categories" maxlength="60" required></label>
      <datalist id="sprite-categories">${categories.map(value => '<option value="' + html(value) + '"></option>').join('')}</datalist>
      <label>PNG 文件<input type="file" accept=".png,image/png" name="files" multiple required></label>
      <p>文件名将作为素材名。同分类下上传同名的新图会保留历史版本。每批最多 32 张，单张最多 10 MB，合计最多 30 MB。</p></div>
      <p data-error role="alert" class="mw-error" hidden></p><footer><button type="button" class="mw-btn" data-cancel>取消</button><button type="submit" class="mw-btn mw-primary">保存素材</button></footer></form>`);
    const form = $('[data-sprite-form]');
    $('[data-cancel]', form).onclick = closeDialog;
    form.onsubmit = async event => {
      event.preventDefault();
      const button = $('button[type=submit]', form);
      if (button.disabled) return;
      button.disabled = true;
      try {
        const files = [...form.elements.files.files];
        if (!files.length || files.length > 32 || files.some(file => file.size > 10 * 1024 * 1024) ||
            files.reduce((size, file) => size + file.size, 0) > 30 * 1024 * 1024)
          throw new Error('每批可选 1–32 张，单张最多 10 MB，合计最多 30 MB。');
        await api('/api/projects/' + id(p.id) + '/game-sprites', 'POST', {
          category: form.elements.category.value.trim(), files: await Promise.all(files.map(readFile)),
        });
        if (form.isConnected && $('#viewer').open) closeDialog();
        await refresh();
        if (location.hash === '#/p/' + id(p.id) + '/models/sprites') notice('素材已保存');
      } catch (error) {
        if (form.isConnected) errorBox(form, error.message);
      } finally {
        button.disabled = false;
      }
    };
  };
  return { destroy() { if ($('[data-sprite-form]') && $('#viewer').open) closeDialog(); } };
}
