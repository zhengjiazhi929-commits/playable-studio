import { createHash } from 'node:crypto';
import { createArtProvider, validateModelViews } from '../tools/model-production/provider.mjs';
import { problem } from '../../core/errors.mjs';
import { activeView } from '../../core/task-state.mjs';

const mediaStages = new Set(['concept', 'model']);
const legacyProvider = '~env-art';
const stageNames = { concept: '2D 概念图', model: '图生 3D' };
export const maxMediaWaitMs = 25 * 60 * 1000;
const endpointId = (url) => url && createHash('sha256').update(url.replace(/\/+$/, '')).digest('hex');

function mediaRequestKey(project, task) {
  if (task.requestKey) return task.requestKey;
  const asset = project.spec.assets.find((a) => a.id === task.assetKey);
  const round = task.reviewRound ? '/review-' + task.reviewRound : '';
  const revision = asset?.productionRevision ? '/revision-' + asset.productionRevision : '';
  return createHash('sha256')
    .update(project.id + '/' + task.key + '/' + task.repairs + round + revision)
    .digest('hex');
}

// A remote render outlives the HTTP request, the editor's asset revision, and
// sometimes the workbench process. Keep its quota and original dispatch target
// separately from the editable project until the supplier confirms a terminal state.
export class MediaJobs {
  constructor(repo, settings, capacity, provider, pollMs) {
    this.repo = repo;
    this.settings = settings;
    this.capacity = capacity;
    this.injected = provider;
    this.pollMs = pollMs;
    this.pending = new Map();
    this.sweeps = new Set();
    this.busy = new Map();
    repo.db.exec(`CREATE TABLE IF NOT EXISTS media_reservations (
      request_key TEXT PRIMARY KEY, provider_id TEXT NOT NULL, data TEXT NOT NULL)`);
    for (const { data } of repo.db.prepare('SELECT data FROM media_reservations').all()) {
      const job = JSON.parse(data);
      this.pending.set(job.key, job);
      this.capacity.restore(job.providerId, job.key);
    }
  }

  store(job) {
    this.repo.db
      .prepare('INSERT OR REPLACE INTO media_reservations VALUES (?, ?, ?)')
      .run(job.key, job.providerId, JSON.stringify(job));
    this.pending.set(job.key, job);
  }

  finish(job) {
    this.repo.db.prepare('DELETE FROM media_reservations WHERE request_key=?').run(job.key);
    this.pending.delete(job.key);
    this.capacity.release(job.providerId, job.key);
  }

  adapter(route) {
    if (!route.explicit && this.injected) return this.injected;
    return createArtProvider({ baseUrl: route.baseUrl, apiKey: route.apiKey, maxInputImages: route.maxInputImages });
  }

  resolve(stage, pin) {
    const route = pin ? this.settings.resolveProvider(pin.providerId, stage) : this.settings.resolve(stage);
    if (route && (!pin?.endpointId || pin.endpointId === endpointId(route.baseUrl))) {
      return {
        ...route,
        model: pin ? pin.model : route.model,
        ...(stage === 'model' && { maxInputImages: (pin ? pin.maxInputImages : route.maxInputImages) ?? 1 }),
        configured: route.configured || Boolean(!route.explicit && this.injected),
      };
    }
    return { providerId: pin.providerId, configured: false };
  }

  // While upgrading, a task with a pre-existing vendor id/request key belongs
  // to the original media endpoint even if a new stage binding is already in use.
  restoreTask(p, t) {
    if (
      p.mode !== 'connected' ||
      (!mediaStages.has(t.op) && t.op !== 'segment') ||
      !t.remote?.id ||
      t.remote.finished ||
      ['done', 'skipped'].includes(t.status) ||
      t.terminalFailure
    )
      return;
    const key = mediaRequestKey(p, t);
    if (this.pending.has(key)) return;
    const pin = t.mediaRoute || { providerId: legacyProvider };
    const job = {
      key,
      stage: t.op,
      project: p.id,
      task: t.key,
      providerId: pin.providerId,
      endpointId: pin.endpointId,
      model: pin.model,
      ...(t.op === 'model' && { maxInputImages: pin.maxInputImages ?? 1 }),
      remoteId: t.remote.id,
    };
    this.store(job);
    this.capacity.restore(job.providerId, key);
  }

  // undefined: ordinary local/non-media task. false: keep queued without
  // spending an execution slot. Otherwise the returned route is pinned for this claim.
  admit(p, t) {
    if (p.mode !== 'connected' || !mediaStages.has(t.op)) return;
    const key = mediaRequestKey(p, t);
    const old = this.pending.get(key);
    const pin =
      old || (t.requestKey || t.remote?.id ? t.mediaRoute || { providerId: legacyProvider } : undefined);
    let route;
    try {
      route = this.resolve(t.op, pin);
    } catch (error) {
      return { key, error };
    }
    if (route.configured && !this.capacity.tryAcquire(route, key)) return false;
    return { key, route };
  }

  releaseUnsubmitted(lease) {
    if (lease?.route && !this.pending.has(lease.key))
      this.capacity.release(lease.route.providerId, lease.key);
  }

  async dispatch(p, t, lease, change, request, signal) {
    if (lease.error) throw lease.error;
    const { key, route } = lease;
    if (!route.configured)
      throw problem(503, stageNames[t.op] + '服务未配置或原供应商地址不可用，任务已保留。');
    const pin = {
      providerId: route.providerId,
      endpointId: endpointId(route.baseUrl),
      model: route.model || '',
      ...(t.op === 'model' && { maxInputImages: route.maxInputImages }),
    };
    const old = this.pending.get(key);
    const job = {
      ...pin,
      key,
      project: p.id,
      task: t.key,
      stage: t.op,
      ...old,
      started: old?.started || Date.now(),
      remoteId: old?.remoteId || t.remote?.id,
    };
    if (
      !change((_, task) => {
        task.requestKey = key;
        task.mediaRoute = pin;
        this.store(job);
      })
    )
      return;
    try {
      return await this.contact(job, route, signal, request);
    } catch (error) {
      if (error.finishedJobId)
        change((_, task) => {
          task.remote = { id: error.finishedJobId, finished: true };
        });
      else if (error.dispatchRejected)
        change((_, task) => {
          delete task.mediaRoute;
          task.requestKey = null;
          task.remote = null;
        });
      throw error;
    }
  }

  async contact(job, route, signal, request) {
    this.busy.set(job.key, (this.busy.get(job.key) || 0) + 1);
    try {
      const adapter = this.adapter(route);
      let result;
      if (job.remoteId) result = await adapter.poll(job.remoteId, { signal, statusOnly: !request });
      else {
        const { inputs, ...body } = request();
        if (body.stage !== job.stage || !mediaStages.has(job.stage) || inputs.some(input => input.part !== undefined))
          throw problem(422, '媒体任务仅支持完整资产概念图与整图建模。');
        if (job.stage === 'model') validateModelViews(inputs, route.maxInputImages);
        // Keep the response to an accepted submission even if the artist takes
        // over while it is in flight. The project fence still discards stale output.
        result = await adapter.submit(
          {
            ...body,
            inputs: inputs.map(({ url, role, view }) => ({
              ...this.repo.file(url), role, ...(job.stage === 'model' && inputs.length > 1 && { view }),
            })),
            idempotencyKey: job.key,
            ...(job.model && { model: job.model }),
          },
          {},
        );
      }
      if (result.status === 'waiting') {
        if (this.pending.has(job.key))
          this.store({ ...job, remoteId: result.id, nextCheck: Date.now() + this.pollMs });
      } else this.finish(job);
      return result;
    } catch (error) {
      // A known terminal result, a preflight rejection, or a rejected POST
      // takes no render slot. Preserve the key on ambiguous transport failures.
      const rejected =
        !job.remoteId &&
        ((!error.submissionAttempted && error.retryable !== true) ||
          (error.status >= 400 && error.status < 500 && error.status !== 408));
      error.dispatchRejected =
        !error.finishedJobId && (rejected || error.status === 404 || error.status === 410);
      if (error.finishedJobId || error.dispatchRejected) this.finish(job);
      else if (this.pending.has(job.key))
        this.store({ ...this.pending.get(job.key), nextCheck: Date.now() + Math.max(this.pollMs, 3000) });
      throw error;
    } finally {
      const count = this.busy.get(job.key) - 1;
      if (count) this.busy.set(job.key, count);
      else this.busy.delete(job.key);
    }
  }

  // Pausing/replacing an asset fences its outputs, but cannot cancel a supplier
  // render. Reconcile those jobs independently so other projects regain quota.
  sweep(kick) {
    let next = Infinity;
    for (const job of this.pending.values()) {
      if (this.busy.has(job.key)) continue;
      const p = this.repo.get(job.project),
        t = p.tasks.find((t) => t.key === job.task);
      if (
        t &&
        mediaRequestKey(p, t) === job.key &&
        ['queued', 'waiting', 'running'].includes(t.status) &&
        (t.viewAngle ? (p.status === 'draft' || p.status === 'running') && activeView(p, t) :
          p.status === 'running' && !p.spec.assets.find((a) => a.id === t.assetKey)?.productionPaused)
      )
        continue;
      if (!job.remoteId) {
        // A disconnected POST may already have been accepted. Never replay a
        // superseded or failed task in the background. Retain its slot for the
        // normal vendor wait window; a human retry still reuses its key.
        const left = job.started + maxMediaWaitMs - Date.now();
        if (left > 0) next = Math.min(next, left);
        else this.finish(job);
        continue;
      }
      const wait = (job.nextCheck || 0) - Date.now();
      if (wait > 0) {
        next = Math.min(next, wait);
        continue;
      }
      if (this.sweeps.size >= 2) break;
      let route;
      try {
        // Retired split jobs may still occupy a real supplier slot. Poll the
        // original, pinned endpoint; never submit a new split request.
        route = this.resolve(job.stage === 'segment' ? 'model' : job.stage, job);
      } catch {
        /* Retry when credentials become readable. */
      }
      if (!route?.configured) {
        next = Math.min(next, 3000);
        continue;
      }
      const work = this.contact(job, route)
        .catch(() => {})
        .finally(() => {
          this.sweeps.delete(work);
          kick();
        });
      this.sweeps.add(work);
    }
    if (Number.isFinite(next)) kick(Math.max(1, next));
  }
}
