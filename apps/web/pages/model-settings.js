import { $, api, closeDialog, errorBox, html, notice, showDialog } from '../ui.js';
import { attachModelSearch } from './model-search.js';
import { MAX_MODEL_INPUT_IMAGES } from '/shared/model-views.js';

export const modelStageLabels = {
  planning: '需求解析与项目规划',
  brief: '需求转美术描述',
  concept: '2D 概念图生成',
  model: '概念图生成 3D 模型',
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

function stageFields(key, title) {
  return `<div class="model-stage" data-stage="${key}">
    <span class="stage-title">${html(title)}</span>
    <select aria-label="${html(title)}的服务" name="provider"></select>
    <div class="stage-model">
      <select name="modelChoice" hidden><option value="">选择模型</option></select>
      <div class="model-search">
        <input type="text" name="modelSearch" role="combobox" aria-label="${html(title)}的可用模型"
          aria-autocomplete="list" aria-expanded="false" aria-controls="model-options-${key}"
          autocomplete="off" spellcheck="false" placeholder="搜索或选择模型">
        <div class="model-search-menu" hidden>
          <div id="model-options-${key}" role="listbox" aria-label="${html(title)}的匹配模型"></div>
          <div class="model-search-empty" role="status" hidden></div>
        </div>
      </div>
      <small class="field-help" data-model-status role="status" hidden></small>
      <button type="button" class="ghost" data-retry-models hidden>重新读取列表</button>
      ${key === 'model' ? '<label>支持的输入图数量（含主图）<input name="maxInputImages" type="number" min="1" max="' + MAX_MODEL_INPUT_IMAGES + '" step="1" value="1" required></label>' : ''}
    </div>
  </div>`;
}

export async function openModelSettings(afterSave) {
  showDialog('模型设置', '<p data-settings-loading role="status">正在读取模型设置…</p>');
  const loading = $('[data-settings-loading]');
  let snapshot;
  try {
    snapshot = await api('/api/model-settings', 'GET', undefined, AbortSignal.timeout(5000));
    if (!Array.isArray(snapshot?.providers) || !snapshot.stages || !snapshot.defaults)
      throw new Error('工作台返回的配置格式无效。');
  } catch (error) {
    if (loading.isConnected && $('#viewer').open) {
      const reason = error.name === 'TimeoutError' ? '本地工作台暂未响应。' : error.message;
      showDialog('模型设置', '<p role="alert">读取本机设置失败。' + html(reason) +
        '</p><button type="button" class="outline" data-retry-settings>重新读取设置</button>');
      $('[data-retry-settings]').onclick = () => openModelSettings(afterSave);
    }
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
      <p class="field-help">选择服务后即可选择模型。只有一个已保存服务、且环节没有环境默认模型时，可以直接选模型。规划、美术描述和地编使用 <code>/chat/completions</code>，概念图生成和图生 3D 使用 <code>/jobs</code>。</p>
      ${Object.entries(modelStageLabels)
        .map(([key, title]) => stageFields(key, title))
        .join('')}
      <p class="field-help" data-catalog-path-note role="status" hidden></p>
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
  const catalogs = new Map();
  const modelDrafts = new Map();
  const imageLimits = new Map();
  const modelSearches = new Map(bindings.map(row => [row, attachModelSearch(row)]));
  const draftKey = (row, providerId) => row.dataset.stage + ':' + providerId;
  for (const row of bindings) {
    const saved = snapshot.stages[row.dataset.stage];
    if (saved) modelDrafts.set(draftKey(row, saved.providerId), saved.model);
  }
  const boundModel = snapshot.stages.model;
  if (boundModel)
    imageLimits.set(JSON.stringify([boundModel.providerId, boundModel.model]), boundModel.maxInputImages ?? 1);

  function syncImageLimit(row) {
    if (row.dataset.stage !== 'model') return;
    const provider = field(row, 'provider').value;
    const model = field(row, 'modelChoice').value;
    const limit = field(row, 'maxInputImages');
    limit.disabled = !provider || !model;
    limit.value = provider
      ? imageLimits.get(JSON.stringify([provider, model])) ?? 1
      : snapshot.defaults.model.maxInputImages ?? 1;
  }
  form.addEventListener('input', event => {
    if (event.target.name !== 'maxInputImages') return;
    const row = event.target.closest('[data-stage]');
    const key = JSON.stringify([field(row, 'provider').value, field(row, 'modelChoice').value]);
    imageLimits.set(key, event.target.value);
  });

  function canReadCatalog(providerId) {
    const saved = snapshot.providers.find(provider => provider.id === providerId);
    const row = rows().find(provider => provider.dataset.provider === providerId);
    return saved && row && field(row, 'baseUrl').value.trim() === saved.baseUrl && !field(row, 'apiKey').value;
  }

  function modelProvider(row) {
    const explicit = field(row, 'provider').value;
    if (explicit || snapshot.defaults[row.dataset.stage]?.configured) return explicit;
    const saved = rows().filter(item => snapshot.providers.some(provider => provider.id === item.dataset.provider));
    return saved.length === 1 ? saved[0].dataset.provider : '';
  }

  // Cache a single in-flight lookup per saved service. Refresh the rows when each service finishes.
  function catalogFor(providerId) {
    if (!canReadCatalog(providerId)) return { status: 'unsaved', models: [] };
    if (catalogs.has(providerId)) return catalogs.get(providerId);
    const cached = Object.hasOwn(snapshot.cachedCatalogs ?? {}, providerId) ? snapshot.cachedCatalogs[providerId] : null;
    const entry = { models: [], ...cached, status: cached?.models.length ? 'refreshing' : 'loading' };
    catalogs.set(providerId, entry);
    api('/api/model-settings/providers/' + encodeURIComponent(providerId) + '/models', 'GET', undefined, AbortSignal.timeout(15000))
      .then(({ models, catalogPath, stale, fetchedAt, partial }) => {
        if (catalogs.get(providerId) !== entry) return;
        if (!Array.isArray(models)) throw new Error('工作台返回的模型目录格式无效，请重新读取列表。');
        const catalog = { models, catalogPath, partial, fetchedAt: fetchedAt || new Date().toISOString() };
        (snapshot.cachedCatalogs ??= {})[providerId] = catalog;
        Object.assign(entry, catalog, { status: 'ready', stale });
      })
      .catch(error => {
        if (catalogs.get(providerId) !== entry) return;
        if (entry.models.length && (!error.status || error.code === 'CATALOG_TEMPORARY')) {
          Object.assign(entry, { status: 'ready', stale: true });
          return;
        }
        if (snapshot.cachedCatalogs) delete snapshot.cachedCatalogs[providerId];
        const message = error.name === 'TimeoutError' ? '模型目录请求超时，请重试。' : error.message;
        Object.assign(entry, { status: 'error', models: [], catalogPath: undefined, message });
      })
      .finally(() => {
        if (!form.isConnected || !$('#viewer').open || catalogs.get(providerId) !== entry) return;
        for (const row of bindings) if (modelProvider(row) === providerId) renderModels(row);
        updateCatalogHint();
      });
    return entry;
  }

  function updateCatalogHint() {
    const messages = [];
    for (const row of rows()) {
      const id = row.dataset.provider, entry = catalogs.get(id);
      if (!entry || !canReadCatalog(id)) continue;
      const name = field(row, 'providerName').value.trim();
      if (entry.status === 'ready' && !entry.stale && !entry.partial && entry.models.length)
        messages.push(name + ' 已返回 ' + entry.models.length + ' 个可选模型。');
      if (entry.catalogPath === '/v1/models')
        messages.push(name + ' 的模型目录位于 /v1/models。使用对话模型时，API 根地址请填写到 /v1。');
    }
    const hint = $('[data-catalog-path-note]', form);
    hint.textContent = messages.join(' ');
    hint.hidden = !messages.length;
  }

  function renderModels(row) {
    const explicit = field(row, 'provider').value;
    const providerId = modelProvider(row);
    const chooser = field(row, 'modelChoice');
    const status = $('[data-model-status]', row), retry = $('[data-retry-models]', row);
    const fallback = snapshot.defaults[row.dataset.stage];
    let placeholder = '选择模型';
    if (!providerId) {
      placeholder = !explicit && fallback?.configured ? '沿用环境配置 · ' + (fallback.model || '服务默认模型') :
        snapshot.providers.length ? '先选择服务' : '先添加并保存服务';
    }
    chooser.replaceChildren(new Option(placeholder, ''));
    const required = Boolean(explicit && canReadCatalog(explicit));
    status.hidden = true;
    retry.hidden = true;
    if (!providerId) {
      modelSearches.get(row)(required);
      syncImageLimit(row);
      return;
    }

    const entry = catalogFor(providerId);
    const saved = snapshot.stages[row.dataset.stage];
    const retain = explicit && saved?.providerId === explicit && !entry.models.includes(saved.model);
    const choices = retain ? [saved.model, ...entry.models] : entry.models;
    const selected = explicit ? modelDrafts.get(draftKey(row, explicit)) : '';
    for (const model of choices) {
      const option = new Option(model, model);
      option.selected = selected === model;
      chooser.append(option);
    }
    let message = '';
    if (entry.status === 'unsaved') message = '保存服务后可读取模型。';
    else if (entry.status === 'loading') message = '正在读取模型…';
    else if (entry.status === 'refreshing') message = '已载入 ' + entry.models.length + ' 个本地缓存型号，可直接选择。';
    else if (entry.status === 'error' || !entry.models.length) {
      retry.hidden = false;
      message = entry.message || '服务未列出可用模型。';
    } else if (entry.stale) {
      const fetched = new Date(entry.fetchedAt);
      const when = Number.isFinite(fetched.getTime()) ? fetched.toLocaleString('zh-CN', { hour12: false }) : '';
      message = entry.partial ? '目录暂时连不上，先显示此前核实过的 ' + entry.models.length + ' 个型号。' :
        '目录暂时连不上，显示' + (when ? ' ' + when + ' ' : '上次') + '保存的列表。';
      retry.hidden = false;
    } else if (retain) message = '已保留原先绑定的型号。';
    if (!choices.length) {
      const waiting = { unsaved: '保存服务后可选', loading: '正在读取模型…', error: '目录读取失败', ready: '暂无可选模型' };
      chooser.options[0].textContent = waiting[entry.status];
    }
    status.textContent = message;
    status.hidden = !message;
    modelSearches.get(row)(required);
    syncImageLimit(row);
  }

  function updateChoices(initial = false) {
    const options = rows().map(row => new Option(field(row, 'providerName').value.trim() || '未命名服务', row.dataset.provider));
    for (const row of bindings) {
      const select = field(row, 'provider');
      const selected = initial ? snapshot.stages[row.dataset.stage]?.providerId : select.value;
      select.replaceChildren(new Option('沿用环境配置', ''), ...options.map(option => option.cloneNode(true)));
      select.value = selected || '';
      renderModels(row);
    }
    updateCatalogHint();
  }
  updateChoices(true);
  providers.addEventListener('input', e => {
    if (['baseUrl', 'apiKey', 'providerName'].includes(e.target.name)) updateChoices();
  });
  form.addEventListener('change', e => {
    const row = e.target.closest('[data-stage]');
    if (!row) return;
    if (e.target.name === 'provider') renderModels(row);
    if (e.target.name === 'modelChoice') {
      const provider = field(row, 'provider'), providerId = modelProvider(row);
      modelDrafts.set(draftKey(row, providerId), e.target.value);
      if (e.target.value && !provider.value) provider.value = providerId;
      renderModels(row);
    }
  });
  form.addEventListener('click', e => {
    const row = e.target.closest('[data-retry-models]')?.closest('[data-stage]');
    if (!row) return;
    catalogs.delete(modelProvider(row));
    bindings.forEach(renderModels);
    updateCatalogHint();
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
    const awaitingCatalog = bindings.filter(row => field(row, 'provider').value && !field(row, 'modelChoice').value &&
      !canReadCatalog(field(row, 'provider').value));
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
          // A new provider can be saved first to discover its models. Preserve the old binding until one is chosen.
          if (awaitingCatalog.includes(row)) return [row.dataset.stage, snapshot.stages[row.dataset.stage]];
          return [
            row.dataset.stage,
            providerId ? { providerId, model: field(row, 'modelChoice').value,
              ...(row.dataset.stage === 'model' && { maxInputImages: Number(field(row, 'maxInputImages').value) })
            } : null,
          ];
        }),
      ),
    };
    const addedProviders = body.providers.filter(provider => !snapshot.providers.some(saved => saved.id === provider.id));
    const needsFirstSelection = addedProviders.some(provider => !Object.values(body.stages).some(binding => binding?.providerId === provider.id));
    save.disabled = true;
    form.inert = true;
    try {
      snapshot = await api('/api/model-settings', 'PUT', body);
      if (form.isConnected && $('#viewer').open && (awaitingCatalog.length || needsFirstSelection)) {
        catalogs.clear();
        for (const row of rows()) {
          const secret = field(row, 'apiKey');
          secret.value = '';
          secret.required = false;
          secret.placeholder = '已保存，留空沿用';
          field(row, 'baseUrl').value = snapshot.providers.find(provider => provider.id === row.dataset.provider).baseUrl;
        }
        updateChoices();
        for (const provider of addedProviders) catalogFor(provider.id);
        notice('服务已保存。选好模型后，再保存模型设置。');
      } else {
        if (form.isConnected && $('#viewer').open) closeDialog();
        notice('已保存模型设置');
      }
    } catch (err) {
      errorBox(form, err.message);
      $('[data-reload]', form).hidden = err.status !== 409;
      return;
    } finally {
      form.inert = false;
      save.disabled = false;
    }
    await afterSave().catch((err) => notice(err.message, true));
  };
}
