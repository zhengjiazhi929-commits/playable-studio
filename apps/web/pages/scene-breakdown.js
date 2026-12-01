import { api, closeDialog, errorBox, html, id, notice, readFile, showDialog, url } from '../ui.js';
import { isSceneAsset } from '../../../shared/scene-kind.js';

const currentConcept = (p, a) => p.artifacts?.findLast(f => f.kind === 'concept' && f.assetKey === a.id && !f.superseded);
const history = (p, a) => (p.sceneBreakdowns || []).filter(row => row.sceneKey === a.id);
const picture = (src, alt) => '<img loading="lazy" src="' + html(url(src)) + '" alt="' + html(alt) + '">';
const label = row => row.mode === 'whole' ? '场景整体制作' : row.assetNames.length + ' 项场景资产';
const fullImage = (src, name) => '<a href="' + html(url(src)) + '" rel="noopener" target="_blank">' + picture(src, name) + '</a>';

export function sceneBreakdownPanel(p, a, selectedVersion) {
  if (!isSceneAsset(a)) return '';
  const all = history(p, a), current = currentConcept(p, a);
  const row = all.find(item => String(item.version) === selectedVersion) || all.at(-1);
  const conceptUrl = row?.conceptUrl || current?.url;
  const stale = row && row.conceptArtifactId !== current?.id;
  const write = p.status === 'draft' && current;
  const versionSelect = all.length > 1 ? '<label>版本 <select data-scene-version>' + all.toReversed().map(item =>
    '<option value="' + item.version + '"' + (row === item ? ' selected' : '') + '>v' + item.version +
    ' · 来源概念图 v' + item.conceptVersion + '</option>').join('') + '</select></label>' : '';
  return '<section class="mw-card" data-scene-breakdown="' + html(a.id) + '"><header class="mw-cardhead"><h3>' + html(a.name) + ' · 场景资产拆解</h3><div class="mw-tools">' +
    versionSelect + (write ? '<button class="mw-btn mw-primary" data-edit-scene-breakdown>上传或修改方案</button>' : '') +
    '</div></header>' + (row ? '<div class="mw-pad"><strong>v' + row.version + ' · ' + label(row) +
      '</strong> · 待美术确认' + (stale ? ' · 来源概念图已有新版' : '') + '</div>' : '') +
    (conceptUrl ? '<div class="scene-breakdown-images"><figure>' + fullImage(conceptUrl, a.name + '来源概念图') +
      '<figcaption>来源概念图' + (row ? ' v' + row.conceptVersion : '') + '</figcaption></figure>' +
      (row?.url ? '<figure>' + fullImage(row.url, a.name + '场景分解图') + '<figcaption>场景分解图 v' + row.version +
        '</figcaption></figure>' : '') + '</div>' : '<div class="mw-empty">等待场景概念图。</div>') +
    (row ? '<div class="mw-pad">' + (row.note ? '<p>' + html(row.note) + '</p>' : '') +
      (row.assetNames.length ? '<h4>场景资产清单</h4><div class="mw-chips">' + row.assetNames.map(name =>
        '<span>' + html(name) + '</span>').join('') + '</div>' : '') +
      (row.assetImages?.length ? '<h4>独立资产图</h4><div class="scene-asset-images">' + row.assetImages.map(file =>
        '<figure>' + fullImage(file.url, file.name) + '<figcaption>' + html(file.name) +
        ' <a href="' + html(url(file.url)) + '" download="' + html(file.name) + '">下载</a></figcaption></figure>')
        .join('') + '</div>' : '') + '</div>' : current ? '<div class="mw-empty">可上传场景分解图，列出需要独立摆放的资产。</div>' : '') + '</section>';
}

export function editSceneBreakdown(p, a, refresh) {
  const base = history(p, a).at(-1), concept = currentConcept(p, a);
  if (!isSceneAsset(a) || p.status !== 'draft' || !concept) return;
  showDialog('保存场景资产拆解', '<form class="mw-dialog" data-breakdown-form><div class="mw-form-fields">' +
    '<label>制作方式<select name="mode"><option value="split">场景拆为独立资产</option><option value="whole">整体制作</option></select></label>' +
    '<label data-split>资产名称（每行一个）<textarea name="assetNames" rows="3" required></textarea></label>' +
    '<label data-split>场景分解图<input name="sheet" type="file" accept="image/png,image/jpeg,image/webp" required></label>' +
    '<label data-split>独立资产图（可选，文件名与资产名称一致）<input name="assetImages" type="file" multiple accept="image/png,image/jpeg,image/webp"></label>' +
    '<label>制作备注<textarea name="note" maxlength="3000" rows="2"></textarea></label></div>' +
    '<p data-error class="mw-error" role="alert" hidden></p><footer><button type="button" class="mw-btn" data-cancel>取消</button>' +
    '<button type="submit" class="mw-btn mw-primary">保存方案</button></footer></form>');
  const form = document.querySelector('[data-breakdown-form]');
  form.querySelector('[data-cancel]').onclick = closeDialog;
  const submit = form.querySelector('[type=submit]');
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const mode = form.elements.mode.value;
      const assetNames = mode === 'split' ? form.elements.assetNames.value.split(/\r?\n/).map(name => name.trim()).filter(Boolean) : [];
      const imageFiles = mode === 'split' ? Array.from(form.elements.assetImages.files) : [];
      const sheet = mode === 'split' ? form.elements.sheet.files[0] : null;
      const images = [...imageFiles, ...(sheet ? [sheet] : [])];
      if (images.some(file => file.size > 10 * 1024 * 1024) || images.reduce((n, file) => n + file.size, 0) > 30 * 1024 * 1024)
        throw new Error('单图最大 10 MB，合计最大 30 MB。');
      await api('/api/projects/' + id(p.id) + '/scene-breakdowns', 'POST', {sceneKey: a.id, conceptArtifactId: concept.id, baseVersion: base?.version ?? 0,
        mode, assetNames, image: sheet ? await readFile(sheet) : null, note: form.elements.note.value.trim(),
        assetImages: await Promise.all(imageFiles.map(async file => ({
          name: file.name.replace(/\.[^.]+$/, '').normalize('NFC'), image: await readFile(file),
        })))});
      if (!form.isConnected) return;
      closeDialog();
      await refresh();
      notice('场景资产拆解已保存。');
    } catch (error) {
      if (form.isConnected) errorBox(form, error.message);
    } finally {
      submit.disabled = false;
    }
  };
  const applyMode = () => {
    const split = form.elements.mode.value === 'split';
    for (const label of form.querySelectorAll('[data-split]')) {
      label.hidden = !split;
      label.querySelector('input,textarea').disabled = !split;
    }
  };
  form.elements.mode.value = base?.mode || 'split';
  form.elements.assetNames.value = base?.assetNames.join('\n') || '';
  form.elements.note.value = base?.note || '';
  form.elements.mode.onchange = applyMode;
  applyMode();
}
