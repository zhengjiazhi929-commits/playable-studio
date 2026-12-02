import { parseSpec } from '../agents/planning/parse-spec.mjs';
import { checkCandidate, matchAsset } from '../agents/planning/decide-reuse.mjs';
import { getAssetVersion } from '../assets/catalog.mjs';
import { problem } from '../core/errors.mjs';
import { log } from '../core/events.mjs';
import { assetRow, completeWith, finishTask, getTask, lastFile, recompute, task } from '../core/task-state.mjs';
import { addModelTasks } from './model-production.mjs';

// Reconcile the graph after parsing and after each individual decision. A pending
// decision owns one slot; it cannot hold back grayboxing or unrelated assets.
export function expand(p) {
  function ensure(op, deps, asset) {
    const key = asset ? op + ':' + asset.id : op;
    let current = getTask(p, key);
    if (!current) {
      current = task(op, deps, asset);
      // Artists can already have prepared model inputs while the project was
      // still a draft. Use the selected design when its production graph opens.
      if (asset?.conceptViews?.baseArtifactId && ['brief', 'concept'].includes(op) && lastFile(p, op, asset.id))
        Object.assign(current, { status: 'done', finishedAt: p.updatedAt });
      p.tasks.push(current);
    } else current.deps = deps;
    return current;
  }
  ensure('layout', ['parse']);
  const placements = [];
  for (const asset of p.spec.assets) {
    const previousMatch = getTask(p, 'match:' + asset.id);
    const match = ensure('match', ['parse'], asset);
    if (!previousMatch && asset.match) {
      // Older projects persisted all decisions under one global match task.
      match.status = asset.match.status === 'review' ? 'blocked' : 'done';
      if (match.status === 'blocked') match.error = '候选模型需要人工核对。';
    }
    const prerequisite = asset.match?.status === 'new' ? addModelTasks(ensure, asset, match.key) : match.key;
    placements.push(ensure('place', ['layout', prerequisite], asset).key);
  }
  ensure('check', placements);
}

export async function runPlanningTask(p, t, search, env) {
  const a = assetRow(p, t);
  switch (t.op) {
    case 'parse': {
      const spec = await parseSpec(p.brief, p.mode, env);
      return completeWith((s) => {
        s.spec = spec;
        expand(s);
      });
    }
    case 'match': {
      const match = await matchAsset(a, p, search, env);
      return (s, job) => {
        assetRow(s, job).match = match;
        if (match.status === 'review') {
          job.status = 'blocked';
          job.error = match.reason || '该模型的复用需要人工确认。';
          log(s, 'attention', job.error, job.key);
        } else {
          finishTask(s, job);
          expand(s);
        }
      };
    }
    default:
      throw problem(403, '未知规划任务。');
  }
}

export function resolveMatch(repo, id, body) {
  return repo.change(id, (p) => {
    const t = getTask(p, 'match:' + body.assetKey),
      a = p.spec.assets.find((a) => a.id === body.assetKey);
    const draft = p.status === 'draft' && p.plannedAt;
    if ((!draft && t?.status !== 'blocked') || a?.match?.status !== 'review')
      throw problem(409, '该对象没有待确认匹配。');
    if (body.newModel) a.match = { status: 'new', manual: true };
    else {
      const c = getAssetVersion(repo, body.assetId, body.version);
      if (
        !a.match.candidates.some((x) => x.id === c.id && x.version === c.version) ||
        !checkCandidate(a, c, p).compatible
      )
        throw problem(422, '候选与该模型的硬性要求不符。');
      a.match = { status: 'reuse', id: c.id, version: c.version, url: c.url, name: c.name, manual: true };
    }
    log(p, 'decision', a.name + ' 的匹配结果已人工确认。', t?.key);
    if (draft) {
      p.spec.revision++;
      return;
    }
    finishTask(p, t);
    expand(p);
    recompute(p);
  });
}
