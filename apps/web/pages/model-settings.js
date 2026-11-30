import { $, api, closeDialog, errorBox, html, notice, showDialog } from '../ui.js';

export const modelStageLabels = {
  planning: '需求解析与项目规划',
  brief: '需求转美术描述',
  concept: '2D 概念图生成',
  segment: '2D 图片组件拆分',
  model: '组件生成 3D 模型',
  scene: '地编 Agent',
};

function providerFields(row) {
  return `<fieldset class="model-provider" data-provider="${html(row.id)}">
    <label>服务名称<input name="providerName" value="${html(row.name)}" placeholder="例如：公司模型网关" required></label>
    <label>API 根地址<input name="baseUrl" type="url" value="${html(row.baseUrl)}" placeholder="https://…" required></label>
    <label>API Key<input type="password" name="apiKey" autocomplete="new-password" placeholder="${row.hasKey ? '已保存，留空沿用' : '输入服务密钥'}" ${row.isNew ? 'required' : ''}></label>
    <label>并发上限<input name="concurrency" type="number" min="1" max="16" step="1" value="${html(row.concurrency)}" required></label>
    <button type="button" class="ghost" data-remove>移除服务</button>
  </fieldset>`;
}

function stageFields(key, title, binding, fallback) {
  const hint = fallback?.configured ? fallback.model || '媒体服务默认模型' : '未配置';
  return `<div class="model-stage" data-stage="${key}">
    <span class="stage-title">${html(title)}</span>
    <select aria-label="${html(title)}的服务" name="provider"></select>
    <input aria-label="${html(title)}的模型 ID" name="model" value="${html(binding?.model)}"
      data-default="${html(hint)}" placeholder="模型 ID">
  </div>`;
}

export async function openModelSettings(afterSave) {
  showDialog('模型设置', '<p data-settings-loading role="status">正在读取模型设置…</p>');
  const loading = $('[data-settings-loading]');
  let snapshot;
  try {
    snapshot = await api('/api/model-settings');
  } catch (error) {
    if (loading.isConnected) loading.textContent = error.message;
    return;
  }
  if (!loading.isConnected || !$('#viewer').open) return;
  showDialog(
    '模型设置',
    `<form class="model-settings">
    <p class="field-help">设置作用于本工作台的公司服务项目。本地样例继续在本机运行。</p>
    <section><div class="settings-heading"><h3>供应商服务</h3>
      <button type="button" class="outline" data-add>添加服务</button></div>
      <p class="field-help">同一服务只需填写一次密钥。并发上限由使用该服务的环节和项目共享。</p>
      <div data-providers>${snapshot.providers.map(providerFields).join('')}</div>
    </section>
    <section><h3>各环节使用的模型</h3>
      <p class="field-help">规划、美术描述和地编使用 <code>/chat/completions</code>。概念图、组件拆分和图生 3D 使用 <code>/jobs</code> 异步任务接口。模型 ID 按供应商提供的名称填写。</p>
      ${Object.entries(modelStageLabels)
        .map(([key, title]) => stageFields(key, title, snapshot.stages[key], snapshot.defaults[key]))
        .join('')}
    </section>
    <p data-error role="alert" class="error-line" hidden></p>
    <div class="buttonset"><button type="submit" class="btn">保存模型设置</button>
      <button type="button" class="outline" data-reload hidden>重新载入设置</button></div>
  </form>`,
  );
  const form = $('.model-settings');
  const providers = $('[data-providers]', form);
  const rows = () => [...providers.querySelectorAll('[data-provider]')];
  const bindings = [...form.querySelectorAll('[data-stage]')];
  const field = (row, name) => $(`[name="${name}"]`, row);
  function updateModelInput(row) {
    const custom = Boolean(field(row, 'provider').value);
    const input = field(row, 'model');
    input.disabled = !custom;
    input.required = custom;
    if (!custom) input.value = '';
    input.placeholder = custom ? '模型 ID' : input.dataset.default;
  }
  function updateChoices(initial = false) {
    const options = rows().map(
      (row) => new Option(field(row, 'providerName').value.trim() || '未命名服务', row.dataset.provider),
    );
    for (const row of bindings) {
      const select = field(row, 'provider');
      const selected = initial ? snapshot.stages[row.dataset.stage]?.providerId : select.value;
      select.replaceChildren(new Option('沿用环境配置', ''), ...options.map((o) => o.cloneNode(true)));
      select.value = selected || '';
      updateModelInput(row);
    }
  }
  updateChoices(true);
  providers.addEventListener('input', (e) => {
    if (e.target.name === 'providerName') updateChoices();
  });
  form.addEventListener('change', (e) => {
    if (e.target.name === 'provider') updateModelInput(e.target.closest('[data-stage]'));
  });
  $('[data-add]', form).onclick = () => {
    providers.insertAdjacentHTML(
      'beforeend',
      providerFields({
        id: 'p-' + crypto.randomUUID(),
        name: '',
        baseUrl: '',
        concurrency: 2,
        isNew: true,
      }),
    );
    updateChoices();
    field(providers.lastElementChild, 'providerName').focus();
  };
  providers.addEventListener('click', (e) => {
    const button = e.target.closest('[data-remove]');
    if (!button) return;
    const row = button.closest('[data-provider]');
    const bound = bindings.find((b) => field(b, 'provider').value === row.dataset.provider);
    if (bound) {
      errorBox(form, '请先为「' + modelStageLabels[bound.dataset.stage] + '」改选服务，再移除当前服务。');
      field(bound, 'provider').focus();
      return;
    }
    row.remove();
    updateChoices();
  });
  $('[data-reload]', form).onclick = () => openModelSettings(afterSave);
  $('#viewer').addEventListener(
    'close',
    () => {
      for (const el of form.querySelectorAll('[name=apiKey]')) el.value = '';
    },
    { once: true },
  );
  form.onsubmit = async (e) => {
    e.preventDefault();
    const save = $('button[type=submit]', form);
    if (save.disabled) return;
    const body = {
      revision: snapshot.revision,
      providers: rows().map((row) => {
        const key = field(row, 'apiKey').value;
        return {
          id: row.dataset.provider,
          name: field(row, 'providerName').value.trim(),
          baseUrl: field(row, 'baseUrl').value.trim(),
          concurrency: Number(field(row, 'concurrency').value),
          ...(key && { apiKey: key }),
        };
      }),
      stages: Object.fromEntries(
        bindings.map((row) => {
          const providerId = field(row, 'provider').value;
          return [
            row.dataset.stage,
            providerId ? { providerId, model: field(row, 'model').value.trim() } : null,
          ];
        }),
      ),
    };
    save.disabled = true;
    try {
      await api('/api/model-settings', 'PUT', body);
      if (form.isConnected && $('#viewer').open) closeDialog();
      notice('已保存模型设置');
    } catch (err) {
      errorBox(form, err.message);
      $('[data-reload]', form).hidden = err.status !== 409;
      return;
    } finally {
      save.disabled = false;
    }
    await afterSave().catch((err) => notice(err.message, true));
  };
}
