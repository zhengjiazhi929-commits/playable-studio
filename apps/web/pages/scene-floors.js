import { $, html, showDialog } from '../ui.js';
import { floorReview } from '../../../shared/scene-floor-issues.js';

export { floorReview };

export function editFloorDialog(project, wireForm, save) {
  const ticket = floorReview(project);
  if (!ticket) return;
  const { floors = [], floorByObjectId = {} } = project.spec.spatial ?? {};
  const objects = project.scene.objects;
  const field = (label, name, value = '') =>
    `<label class="field">${label}<input name="${name}" type="number" required step="any" min="-1000" max="1000" value="${html(value)}"></label>`;
  const row = (floor, readOnly = false) => `<fieldset class="form-stack" data-floor-row><legend>楼层</legend>
    <label class="field">楼层标识<input name="floorId" required maxlength="100" pattern="[A-Za-z0-9_\\-]+" value="${html(floor.id)}" ${readOnly ? 'readonly' : ''}></label>
    ${field('楼面高度 Y（米）', 'height', floor.y)}
    <div class="field-pair">${field('左边界 X', 'minX', floor.bounds?.[0])}${field('右边界 X', 'maxX', floor.bounds?.[2])}</div>
    <div class="field-pair">${field('后边界 Z', 'minZ', floor.bounds?.[1])}${field('前边界 Z', 'maxZ', floor.bounds?.[3])}</div>
    ${readOnly ? '' : '<button type="button" data-remove-floor class="scw-btn">移除此楼层</button>'}</fieldset>`;
  const issueText = (ticket.issues ?? []).map((i) => i.message).join('。');
  showDialog(
    '更正楼层与行走边界',
    `<form id="scene-floors" class="form-stack">
    <p>${html(issueText)}</p><p>填写场景中的实际尺寸（米）。保存后，平台保留物体当前摆放并重新检查。</p>
    <div data-floor-list class="form-stack">${floors.length ? floors.map((f) => row(f, true)).join('') : row({ id: 'floor-1' })}</div>
    <button type="button" data-add-floor class="scw-btn">添加楼层</button>
    <fieldset class="form-stack"><legend>物体所在楼层</legend>${objects
      .map((o) => {
        const old =
          o.placement?.floorId ?? o.floorId ?? floorByObjectId[o.id] ?? floorByObjectId[o.assetKey] ?? '';
        return `<label class="field">${html(o.name)} · ${html(o.id)}<select data-floor-object="${html(o.id)}" data-value="${html(old)}" ${old && (o.locked || o.artistLocked) ? 'disabled' : ''}></select></label>`;
      })
      .join('')}</fieldset>
    <p class="error-line" data-error role="alert" hidden></p><button class="scw-btn scw-primary" type="submit">保存并复查</button></form>`,
  );
  const form = $('#scene-floors'),
    list = $('[data-floor-list]', form);
  const rows = () => [...list.querySelectorAll('[data-floor-row]')];
  function refresh() {
    const names = rows()
      .map((r) => $('[name=floorId]', r).value.trim())
      .filter(Boolean);
    for (const select of form.querySelectorAll('[data-floor-object]')) {
      const current = select.value || select.dataset.value;
      select.innerHTML =
        '<option value="">沿用场景默认楼层</option>' +
        names.map((k) => `<option value="${html(k)}">${html(k)}</option>`).join('');
      select.value = names.includes(current) ? current : '';
      select.dataset.value = select.value;
    }
  }
  refresh();
  list.onchange = (e) => {
    if (e.target.name === 'floorId') refresh();
  };
  list.onclick = (e) => {
    if (e.target.closest('[data-remove-floor]') && rows().length > 1) {
      e.target.closest('[data-floor-row]').remove();
      refresh();
    }
  };
  $('[data-add-floor]', form).onclick = () => {
    let i = 1;
    const ids = new Set(rows().map((r) => $('[name=floorId]', r).value));
    while (ids.has('floor-' + i)) i++;
    list.insertAdjacentHTML('beforeend', row({ id: 'floor-' + i }));
    refresh();
  };
  for (const select of form.querySelectorAll('[data-floor-object]'))
    select.onchange = () => {
      select.dataset.value = select.value;
    };
  const requestId = crypto.randomUUID();
  wireForm(form, () => {
    const floors = rows().map((row) => {
      const value = (name) => $('[name=' + name + ']', row).value;
      return {
        id: value('floorId').trim(),
        y: Number(value('height')),
        bounds: ['minX', 'minZ', 'maxX', 'maxZ'].map((k) => Number(value(k))),
      };
    });
    const floorByObjectId = Object.fromEntries(
      [...form.querySelectorAll('[data-floor-object]')]
        .filter((s) => s.value)
        .map((s) => [s.dataset.floorObject, s.value]),
    );
    return save({
      version: project.scene.version,
      specRevision: project.spec.revision ?? 0,
      feedbackId: ticket.id,
      requestId,
      floors,
      floorByObjectId,
    });
  });
}
