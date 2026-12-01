import { api, html, id, notice } from '../ui.js';

export function assetCardPanel(modelUrl) {
  return '<section class="mw-card mw-pad" data-size-card="' + html(modelUrl) + '">' +
    '<h3>模型说明卡</h3><p data-card-status aria-live="polite">正在读取测量结果…</p></section>';
}

const fmt = value => Number(value.toFixed(4)).toString();
const formatPoint = v => v.map(fmt).join('，');
export function wireAssetCard(panel, projectId, assetKey) {
  const endpoint = '/api/projects/' + id(projectId) + '/asset-card/' + id(assetKey);
  let card, form, picking, dirty = false, busy = false, edits = {}, stale = false;
  const status = message => { panel.querySelector('[data-card-status]').textContent = message; };
  async function load() {
    const data = await api(endpoint);
    if (!panel.isConnected) return;
    if (data.modelUrl !== panel.dataset.sizeCard) {
      status('历史版本仅供查看，切回当前模型可编辑说明卡。'); return;
    }
    card = data;
    panel.insertAdjacentHTML('beforeend', '<form class="mw-dialog" data-model-calibration>' +
      '<p data-card-measure></p><div class="mw-tools">' +
      '<button class="mw-btn" type="button" data-pick="front">在模型上标正面</button>' +
      '<button class="mw-btn" type="button" data-pick="interaction">在模型上标交互点</button></div>' +
      '<p data-card-marks></p><div class="mw-tools"><label>校准尺寸 <select name="axis">' +
      '<option value="">沿用规格或占位物</option><option value="width">宽（米）</option>' +
      '<option value="height">高（米）</option><option value="depth">深（米）</option></select></label>' +
      '<label>目标值 <input name="meters" type="number" min="0.000001" step="any" disabled></label></div>' +
      '<footer><button class="mw-btn" type="button" data-clear>清除方向与交互点</button>' +
      '<button class="mw-btn mw-primary" type="submit">保存说明卡</button></footer></form>');
    form = panel.querySelector('form');
    show();
    form.onclick = event => {
      const button = event.target.closest('button');
      if (button?.dataset.pick) {
        if (picking === button.dataset.pick) { picking = null; status('已退出选点。'); return; }
        picking = button.dataset.pick;
        status(picking === 'front' ? '请点上方预览中朝向玩家的侧面。' : '请点上方预览中的交互位置。');
      } else if (button?.hasAttribute('data-clear')) {
        Object.assign(edits, { front: null, interaction: null });
        picking = null;
        dirty = true;
        updateMarks();
        status('标记已清除，保存后生效。');
      }
    };
    form.oninput = () => {
      dirty = true;
      form.elements.meters.disabled = !form.elements.axis.value;
      form.elements.meters.required = !!form.elements.axis.value;
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (busy || !form.reportValidity()) return;
      const axis = form.elements.axis.value, targetSize = axis ? { axis, meters: Number(form.elements.meters.value) } : null;
      busy = true;
      const save = form.querySelector('[type=submit]');
      save.disabled = true;
      try {
        card = await api(endpoint, 'PATCH', { version: card.version, modelUrl: card.modelUrl, expectedRevision: card.revision,
          ...edits, targetSize });
        if (!panel.isConnected) return;
        edits = {}; dirty = false; picking = null;
        show();
        notice('模型说明卡已保存');
      } catch (error) {
        if (panel.isConnected) status(error.message);
        if (error.status === 409) { dirty = false; picking = null; stale = true; }
      } finally { busy = false; if (!stale) save.disabled = false; }
    };
  }
  function updateMarks() {
    const marks = { ...card, ...edits };
    form.querySelector('[data-card-marks]').textContent = '正面方向 ' + (marks.front ? formatPoint(marks.front) : '待标注') +
      '　交互点 ' + (marks.interaction ? formatPoint(marks.interaction) : '待标注');
  }
  function show() {
    form.elements.axis.value = card.targetSize?.axis ?? '';
    form.elements.meters.value = card.targetSize?.meters ?? '';
    form.elements.meters.disabled = !card.targetSize;
    form.elements.meters.required = !!card.targetSize;
    const sizeSource = {model:'沿用 GLB 尺寸，实际大小待核对',artist:'按美术标注校准',spec:'按项目规格校准',placeholder:'按已确认占位尺寸校准'};
    form.querySelector('[data-card-measure]').textContent = '宽 × 高 × 深　' +
      card.dimensions.map(n => fmt(n * card.uniformScale)).join(' × ') + ' 米　·　' +
      sizeSource[card.sizeSource] + '　·　等比缩放 ' + fmt(card.uniformScale) + ' 倍';
    status('模型 v' + card.version + ' · 摆放数据第 ' + card.revision + ' 版');
    updateMarks();
  }
  load().catch(error => { if (panel.isConnected) status(error.message); });
  return {
    dirty: () => dirty || busy || Boolean(picking),
    pick(hit) {
      if (!card || !picking || !hit || busy || stale) return;
      if (picking === 'front') {
        const length = Math.hypot(hit.normal[0], hit.normal[2]);
        if (length < 0.15) { status('请点模型侧面，顶面或底面无法标记正面。'); return; }
        edits.front = [hit.normal[0] / length, 0, hit.normal[2] / length];
      } else edits.interaction = hit.point;
      dirty = true; picking = null;
      updateMarks();
      status('标记已更新，保存后生效。');
    },
  };
}
