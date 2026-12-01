import { addArtifact, getTask, task } from '../core/task-state.mjs';
import { log, now } from '../core/events.mjs';
import { checkScene } from '../capabilities/tools/scene/spatial.mjs';

export const MAX_SCENE_REPAIRS = 2;

// A check and the repair ticket it creates are committed in the same project transaction.
export function inspectBatch(project, repo, owner, stage, assetReport) {
  const report = checkScene(project.scene, project.spec);
  if (stage === 'graybox' && owner.op === 'layout' && owner.placementIssues?.length &&
      !project.artifacts.some(a => a.kind === 'graybox-check')) {
    const key = issue => JSON.stringify([issue.code,issue.objectIds,issue.phase]);
    report.issues = [...new Map([...report.issues,...owner.placementIssues].map(i => [key(i),i])).values()];
    report.ok = false;
    report.verified = false;
  }
  const reviewOnly = (project.spec.sceneRequirements?.required || []).filter(row =>
    !(project.spec.spatial?.rules || []).some(rule => rule.source === row.text));
  const result = { ...assetReport, ...report, sceneVersion:project.scene.version,
    verified:report.verified && reviewOnly.length === 0, specRevision:project.spec.revision, stage, reviewOnly };
  const url = repo.saveFile(Buffer.from(JSON.stringify(result)), 'application/json');
  addArtifact(project, owner, stage === 'graybox' ? 'graybox-check' : 'scene-check', url,
    stage === 'graybox' ? '占位场景检查' : '正式场景检查');
  project.sceneInspection = { ...result, url };
  const prior = project.sceneRepair;
  const sameSeries = prior?.stage === stage && prior.status !== 'resolved';
  const previous = sameSeries && project.sceneFeedback?.find(row => row.id === prior.feedbackId && row.status !== 'applied');
  if (!report.ok && previous && prior.version === project.scene.version) return false;
  if (previous) {
    const job = getTask(project,previous.taskKey);
    if (job && ['queued','waiting'].includes(job.status)) job.status = 'skipped';
    closeRepairTicket(project,previous);
    previous.resolvedBy = report.ok ? 'scene-rechecked' : 'replaced-by-new-check';
  }
  if (report.ok) {
    if (prior?.stage === stage) prior.status = 'resolved';
    return true;
  }
  const attempts = sameSeries ? prior.attempts : 0;
  const locked = new Set(project.scene.objects.filter(o => o.locked || o.artistLocked).map(o => o.id));
  const editableIds = [...new Set(report.issues.flatMap(i => i.objectIds || []))]
    .filter(id => project.scene.objects.some(o => o.id === id) && !locked.has(id));
  const needsFloor = report.issues.some(i => ['ROUTE_FLOOR_UNVERIFIED','FLOOR_UNKNOWN','FLOOR_INVALID'].includes(i.code));
  const manual = needsFloor || !editableIds.length || attempts >= MAX_SCENE_REPAIRS;
  const id = 'spatial-' + stage + '-' + project.scene.version + '-' + (project.sceneFeedback?.length || 0);
  const ticket = {id, source:'scene-check', target:'scene', checkpoint:stage, version:project.scene.version,
    feedback:report.issues.map(issue => issue.message).join('；').slice(0,2500),
    issues:report.issues, editableIds, lockedIds:[...locked], receivedAt:now(),
    operations:Object.fromEntries(editableIds.map(key => [key,['move','rotate']])),
    status:manual ? 'manual' : 'queued'};
  if (manual) ticket.error = needsFloor ? '请美术补充楼层高度、边界和物体所在楼层。' :
    attempts >= MAX_SCENE_REPAIRS ? '已达到两轮自动返修，请美术处理。' : '需要补充场景条件或由美术调整锁定物件。';
  else {
    const job = task('feedback',['layout']);
    job.key = 'feedback:' + id;
    job.feedbackId = id;
    ticket.taskKey = job.key;
    project.tasks.push(job);
  }
  (project.sceneFeedback ??= []).push(ticket);
  project.sceneRepair = {stage, status:manual ? 'manual' : 'queued', attempts:manual ? attempts : attempts+1,
    version:project.scene.version, feedbackId:id};
  // canClaimTask holds the final check until the open feedback ticket has been handled.
  const check = getTask(project,'check');
  if (check) { check.status = 'queued'; check.error = null; }
  project.reviewedVersion = null;
  if (project.status === 'complete' || project.status === 'review') project.status = 'running';
  log(project,manual ? 'attention' : 'repair', ticket.error || '地编根据场景检查返修：' + ticket.feedback, ticket.taskKey || owner.key);
  return false;
}

export function closeRepairTicket(project, row) {
  row.status = 'applied';
  row.resultVersion = project.scene.version;
  row.appliedAt = now();
}

export function protectArtistEdits(project, previous) {
  if (!previous || !project.scene) return;
  const objects = new Map(previous.objects.map(o => [o.id,o]));
  for (const o of project.scene.objects) {
    const old = objects.get(o.id);
    if (!old) continue;
    const changed = (a,b) => Math.abs(a-b) > 0.0001;
    const scale = o.engineTransform?.scale ?? [1,1,1];
    const oldScale = old.engineTransform?.scale ?? [1,1,1];
    const resized = scale.some((n,i) => changed(n,oldScale[i]));
    const angles = obj => obj.engineTransform?.euler ?? [0,obj.rotation ?? 0,0];
    const rotated = angles(o).some((v,i) => changed(Math.sin((v-angles(old)[i])*Math.PI/360),0));
    if (resized && !o.modelUrl) o.referenceSize = [...scale];
    if (resized || rotated || changed(old.x,o.x) || changed(old.z,o.z) ||
        changed(old.engineTransform?.y ?? 0,o.engineTransform?.y ?? 0)) o.artistLocked = true;
  }
}
