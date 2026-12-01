import { createHash } from 'node:crypto';
import { problem } from '../core/errors.mjs';
import { log, now } from '../core/events.mjs';
import { getTask, hasSceneClaim, recompute } from '../core/task-state.mjs';
import { normalizeSceneContract } from '../agents/planning/scene-requirements.mjs';
import { closeRepairTicket, inspectBatch } from './scene-inspection.mjs';
import { floorReview } from '../shared/scene-floor-issues.js';

function strictKeys(value, keys) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}

// Human annotations change the floor contract and its instance bindings only.
// No transform, phase, camera, light, path or asset can be changed by this endpoint.
export function editSceneFloors(repo, id, input) {
  if (
    !strictKeys(input, ['version', 'specRevision', 'feedbackId', 'requestId', 'floors', 'floorByObjectId']) ||
    !Number.isInteger(input.version) ||
    !Number.isInteger(input.specRevision) ||
    typeof input.feedbackId !== 'string' ||
    !input.feedbackId ||
    typeof input.requestId !== 'string' ||
    !input.requestId.trim() ||
    input.requestId.length > 200 ||
    !Array.isArray(input.floors) ||
    input.floors.length === 0 ||
    input.floors.some((floor) => !strictKeys(floor, ['id', 'y', 'bounds'])) ||
    !input.floorByObjectId ||
    typeof input.floorByObjectId !== 'object' ||
    Array.isArray(input.floorByObjectId)
  )
    throw problem(422, '请提供当前版本、待处理的检查项、楼层高度、边界和物件所在楼层。');
  const signature = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  return repo.change(id, (p) => {
    if (p.lastFloorEdit?.requestId === input.requestId) {
      if (p.lastFloorEdit.signature !== signature) throw problem(409, '请求标识已用于另一份楼层更正。');
      return;
    }
    if (!p.scene || p.scene.version !== input.version || (p.spec?.revision ?? 0) !== input.specRevision)
      throw problem(409, '场景或规格版本已更新，请刷新楼层数据。');
    const ticket = floorReview(p);
    if (!ticket || ticket.id !== input.feedbackId)
      throw problem(409, '此版本没有可更正的楼层检查项，请刷新检查结果。');
    if (hasSceneClaim(p) || p.sceneControl?.paused || p.pendingSceneEdit)
      throw problem(409, '请等待当前场景写入结束或交回手调现场，再更正楼层资料。');
    const prior = p.spec.spatial ?? {};
    const knownIds = new Set(input.floors.map((floor) => floor.id));
    if ((prior.floors ?? []).some((floor) => !knownIds.has(floor.id)))
      throw problem(422, '此操作不能移除已有楼层。');
    const incoming = normalizeSceneContract(
      {
        sceneRequirements: p.spec.sceneRequirements,
        spatial: { ...prior, floors: input.floors, floorByObjectId: input.floorByObjectId },
      },
      p.spec.assets,
    ).spatial;
    const resolved = {};
    for (const [ref, floor] of Object.entries(incoming.floorByObjectId)) {
      const matches = p.scene.objects.filter((o) => o.id === ref);
      const obj = matches[0] ?? p.scene.objects.find((o) => o.assetKey === ref);
      if (!obj || (resolved[obj.id] && resolved[obj.id] !== floor))
        throw problem(422, '同一场景物体有缺失或冲突的楼层分配。');
      resolved[obj.id] = floor;
    }
    let bindingChanged = false;
    for (const obj of p.scene.objects) {
      const old = obj.placement?.floorId ?? obj.floorId;
      const floor = resolved[obj.id];
      if (old && !floor) throw problem(422, '必须保留或明确更新已分配楼层的物件。');
      if (floor && old && floor !== old && (obj.artistLocked || obj.locked))
        throw problem(409, '该物体已锁定，无法更改其楼层。');
      if (floor && floor !== old) {
        obj.placement = { ...obj.placement, floorId: floor };
        bindingChanged = true;
      }
    }
    const floorChanged =
      (prior.floors?.length ?? 0) !== incoming.floors.length ||
      incoming.floors.some((f) => {
        const previous = prior.floors?.find((x) => x.id === f.id);
        return !previous || previous.y !== f.y || f.bounds.some((edge, i) => edge !== previous.bounds?.[i]);
      });
    const assignmentsChanged = p.scene.objects.some(
      (o) => (prior.floorByObjectId?.[o.id] ?? prior.floorByObjectId?.[o.assetKey]) !== resolved[o.id],
    );
    if (!floorChanged && !assignmentsChanged && !bindingChanged)
      throw problem(422, '楼层资料没有变化，请更正实际高度、边界或楼层分配后复查。');
    p.spec.spatial = { ...prior, floors: incoming.floors, floorByObjectId: resolved };
    p.spec.revision = (p.spec.revision ?? 0) + 1;
    p.scene.version++;
    p.witness = null;
    p.reviewedVersion = null;
    p.lastFloorEdit = { requestId: input.requestId, signature, at: now() };
    closeRepairTicket(p, ticket);
    const repairTask = ticket.taskKey && getTask(p, ticket.taskKey);
    if (repairTask && !['done', 'skipped'].includes(repairTask.status)) {
      repairTask.status = 'skipped';
      repairTask.finishedAt = now();
      repairTask.error = null;
    }
    p.sceneRepair.status = 'resolved';
    const check = getTask(p, 'check');
    if (check) {
      check.status = 'queued';
      check.error = null;
    }
    log(p, 'manual', '美术已更正楼层与行走边界，正在按新规格复查。', ticket.taskKey, {
      sceneVersion: p.scene.version,
      specRevision: p.spec.revision,
      feedbackId: ticket.id,
    });
    if (ticket.checkpoint === 'graybox') inspectBatch(p, repo, getTask(p, 'layout'), 'graybox');
    recompute(p);
  });
}
