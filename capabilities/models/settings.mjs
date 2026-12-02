import { homedir } from 'node:os';
import { join } from 'node:path';
import { problem } from '../../core/errors.mjs';
import { ModelSecrets } from '../../storage/model-secrets.mjs';
import { catalogCredentialTag } from './model-catalog.mjs';
import { MAX_MODEL_INPUT_IMAGES } from '../../shared/model-views.js';

export const modelStages = Object.freeze(['planning', 'brief', 'concept', 'model', 'scene']);
const mediaStages = new Set(['concept', 'model']);
const defaults = () => Object.fromEntries(modelStages.map((stage) => [stage, null]));
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const gatewayId = '~env-gateway',
  artId = '~env-art';

function text(value, max, error) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    /[\u0000-\u001f\u007f]/u.test(value)
  )
    throw problem(400, error);
  return value.trim();
}

function serviceUrl(value) {
  let url;
  try {
    url = new URL(text(value, 2048, '请填写有效的服务地址。'));
  } catch {
    throw problem(400, '请填写有效的服务地址。');
  }
  const localHttp = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !localHttp) || url.username || url.password || /[?#]/.test(url.href))
    throw problem(400, '服务地址须使用 HTTPS 或本机 HTTP，且不能包含凭据、查询参数或片段。');
  return url.href.replace(/\/+$/, '');
}

function envRoute(env, stage) {
  const media = mediaStages.has(stage);
  const baseUrl = (media ? env.STUDIO_ART_URL : env.STUDIO_MODEL_URL) || '';
  const apiKey = (media ? env.STUDIO_ART_KEY : env.STUDIO_MODEL_KEY) || '';
  const model = media ? '' : (stage === 'scene' && env.STUDIO_SCENE_MODEL) || env.STUDIO_MODEL || '';
  const inheritedLimit = Number(env.STUDIO_3D_MAX_INPUT_IMAGES || 1);
  return {
    providerId: media ? artId : gatewayId,
    baseUrl,
    apiKey,
    model,
    ...(stage === 'model' && { maxInputImages: validInputLimit(inheritedLimit) ? inheritedLimit : 1 }),
    concurrency: 2,
    configured: Boolean(baseUrl && apiKey && (media || model)),
    explicit: false,
  };
}

function validInputLimit(value) {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_MODEL_INPUT_IMAGES;
}

export class ModelSettings {
  constructor(repo, env = process.env) {
    this.repo = repo;
    this.env = env;
    this.secrets = new ModelSecrets(
      env.STUDIO_MODEL_SETTINGS_KEY_FILE ||
        join(homedir(), '.config', 'playable-studio', 'model-settings.key'),
    );
  }

  state() {
    const row = this.repo.modelSettings();
    if (!row) return { revision: 0, providers: [], stages: defaults() };
    const saved = JSON.parse(row.state);
    return {
      revision: row.revision, providers: saved.providers,
      stages: Object.fromEntries(modelStages.map(stage => [stage, saved.stages[stage] ?? null])),
    };
  }

  publicView(state = this.state()) {
    const cachedCatalogs = Object.create(null);
    const providers = state.providers.map(({ sealedKey, ...provider }) => {
      const hasKey = Boolean(this.secrets.decrypt({ ...provider, sealedKey }));
      const cached = hasKey && this.repo.providerCatalog(provider.id, catalogCredentialTag(sealedKey));
      if (cached) {
        cachedCatalogs[provider.id] = {
          models: cached.models,
          fetchedAt: cached.fetchedAt,
          ...(cached.catalogPath && { catalogPath: cached.catalogPath }),
          ...(cached.partial && { partial: true }),
        };
      }
      return { ...provider, hasKey };
    });
    const inherited = Object.fromEntries(
      modelStages.map((stage) => {
        const { baseUrl, model, configured, maxInputImages } = envRoute(this.env, stage);
        let address = '';
        try {
          address = serviceUrl(baseUrl);
        } catch {
          /* Never expose credentials embedded in an inherited URL. */
        }
        return [stage, { configured, baseUrl: address, model, ...(stage === 'model' && { maxInputImages }) }];
      }),
    );
    return { revision: state.revision, providers, stages: state.stages, defaults: inherited, cachedCatalogs };
  }

  resolveProvider(providerId, stage, state = this.state()) {
    if (!modelStages.includes(stage)) throw problem(400, '未知模型环节。');
    const inherited = envRoute(this.env, stage);
    if (inherited.providerId === providerId) return inherited;
    return this.savedProvider(providerId, state);
  }

  savedProvider(providerId, state = this.state()) {
    const provider = state.providers.find((p) => p.id === providerId);
    if (!provider) return null;
    const apiKey = this.secrets.decrypt(provider);
    return {
      providerId,
      baseUrl: provider.baseUrl,
      apiKey,
      concurrency: provider.concurrency,
      configured: Boolean(apiKey),
      explicit: true,
      model: '',
    };
  }

  resolve(stage) {
    if (!modelStages.includes(stage)) throw problem(400, '未知模型环节。');
    const state = this.state(),
      binding = state.stages[stage];
    if (!binding) return envRoute(this.env, stage);
    return {
      ...this.resolveProvider(binding.providerId, stage, state),
      model: binding.model,
      ...(stage === 'model' && { maxInputImages: binding.maxInputImages ?? 1 }),
    };
  }

  save(input) {
    if (!Number.isSafeInteger(input?.revision) || input.revision < 0)
      throw problem(400, '请先读取当前模型设置版本。');
    if (!Array.isArray(input.providers) || input.providers.length > 64 || !record(input.stages))
      throw problem(400, '请提交服务列表和各环节的模型设置，最多支持 64 个服务。');
    return this.repo.transaction(() => {
      const old = this.state();
      if (old.revision !== input.revision)
        throw problem(409, '模型设置已更新，请重新打开设置后再保存。', 'MODEL_SETTINGS_CONFLICT');
      const previous = new Map(old.providers.map((p) => [p.id, p]));
      const seen = new Set(),
        stages = defaults();
      const providers = input.providers.map((row) => {
        if (
          !record(row) ||
          typeof row.id !== 'string' ||
          !/^[A-Za-z0-9][\w-]{0,79}$/.test(row.id) ||
          seen.has(row.id)
        )
          throw problem(400, '服务 ID 无效或重复。');
        seen.add(row.id);
        const name = text(row.name, 100, '请填写服务名称（最多 100 字）。'),
          baseUrl = serviceUrl(row.baseUrl);
        const concurrency = row.concurrency ?? 2;
        if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16)
          throw problem(400, '服务并发上限需为 1–16 的整数。');
        const provider = { id: row.id, name, baseUrl, concurrency };
        const oldProvider = previous.get(row.id);
        if (row.apiKey === undefined || row.apiKey === '') {
          if (!oldProvider || oldProvider.baseUrl !== baseUrl)
            throw problem(
              400,
              oldProvider ? '服务地址已变化，请重新输入此地址的 API Key。' : '新服务需填写 API Key。',
            );
          return { ...provider, sealedKey: oldProvider.sealedKey };
        }
        const key = text(row.apiKey, 4096, 'API Key 无效。');
        if (!/^[!-~]+$/.test(key)) throw problem(400, 'API Key 含无效字符。');
        return { ...provider, sealedKey: this.secrets.encrypt(provider, key) };
      });
      for (const [stage, binding] of Object.entries(input.stages)) {
        if (!modelStages.includes(stage)) throw problem(400, '存在未知的模型环节。');
        if (binding === null) continue;
        if (!record(binding) || !seen.has(binding.providerId)) throw problem(400, '请为该环节选择已有服务。');
        stages[stage] = {
          providerId: binding.providerId,
          model: text(binding.model, 240, '请填写环节使用的模型 ID。'),
        };
        if (stage === 'model') {
          const sameBinding = old.stages.model?.providerId === binding.providerId && old.stages.model.model === binding.model;
          const limit = binding.maxInputImages ?? (sameBinding ? old.stages.model.maxInputImages : 1) ?? 1;
          if (!validInputLimit(limit))
            throw problem(400, '图生 3D 的输入图上限需为 1–' + MAX_MODEL_INPUT_IMAGES + ' 的整数。');
          stages.model.maxInputImages = limit;
        }
      }
      const moved = new Set(
        old.providers
          .filter((p) => !providers.some((n) => n.id === p.id && n.baseUrl === p.baseUrl))
          .map((p) => p.id),
      );
      if (moved.size && this.repo.pendingMediaProviders().some((id) => moved.has(id)))
        throw problem(
          409,
          '这个服务还有已提交的媒体任务。可以先切换环节绑定，待原任务结束后再修改地址或删除服务。',
          'MODEL_PROVIDER_BUSY',
        );
      const next = { providers, stages };
      for (const oldProvider of old.providers) {
        const current = providers.find(p => p.id === oldProvider.id);
        if (current?.sealedKey !== oldProvider.sealedKey) this.repo.deleteProviderCatalog(oldProvider.id);
      }
      this.repo.putModelSettings(old.revision + 1, next);
      return this.publicView({ revision: old.revision + 1, ...next });
    });
  }
}
