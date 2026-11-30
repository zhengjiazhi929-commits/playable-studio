import { askModel } from '../../capabilities/models/gateway.mjs';
import { planScene, layoutConflicts } from '../../capabilities/tools/scene/tools.mjs';
import { problem } from '../../core/errors.mjs';
import { log } from '../../core/events.mjs';
import { completeWith } from '../../core/task-state.mjs';
import { sceneItemsFor } from '../planning/parse-spec.mjs';
import { renderGrayboxOverview } from '../../capabilities/tools/scene/graybox-preview.mjs';
import { observeSceneWork, recordSceneProgress } from './progress.mjs';

async function initialLayout(p, t, env, usesEditor, report) {
  let spec = p.spec;
  if (p.mode === 'connected' && !usesEditor) {
    report('planning', '地编正在为各类资产规划初始坐标。');
    const layout = await askModel(
      env,
      'scene',
      '根据场景要求为每一款资产分配初始地面坐标。输出 placements 对象数组，每项 id,x,z。坐标范围 -12 至 12，保留通道。',
      {
        notes: spec.sceneNotes,
        sceneItems: sceneItemsFor(spec),
        assets: spec.assets.map(({ id, name, instances }) => ({ id, name, instances })),
        previousIssue: t.previousIssue || null,
      },
    );
    const valid =
      Array.isArray(layout.placements) &&
      layout.placements.length === spec.assets.length &&
      spec.assets.every((a) =>
        layout.placements.some(
          (q) =>
            q?.id === a.id &&
            Number.isFinite(q.x) &&
            Number.isFinite(q.z) &&
            Math.abs(q.x) <= 12 &&
            Math.abs(q.z) <= 12,
        ),
      );
    if (!valid) {
      const reason = '每款资产应有唯一的初始坐标，且 x、z 都在 -12 到 12 之间。';
      if (t.repairs >= 1) throw problem(422, '地编返修后坐标仍无效。' + reason);
      return (s, j) => {
        j.status = 'queued';
        j.repairs++;
        j.previousIssue = reason;
        log(s, 'repair', '将坐标校验反馈给地编重新规划。', j.key);
        recordSceneProgress(s, 'layout-retry', '初始坐标未通过检查，地编将重新规划。', { taskKey: j.key });
      };
    }
    spec = {
      ...spec,
      assets: spec.assets.map((a) => ({
        ...a,
        x: layout.placements.find((q) => q.id === a.id).x,
        z: layout.placements.find((q) => q.id === a.id).z,
      })),
    };
  }
  report('preparing-layout', usesEditor ? '正在整理要送入引擎的占位物件和镜头。' : '正在工作台搭建占位物件和镜头。');
  const scene = planScene(spec);
  const issues = layoutConflicts(scene, spec);
  if (issues.length && !usesEditor) {
    const reason = issues.join('；');
    if (p.mode === 'connected' && t.repairs < 2)
      return (s, j) => {
        j.status = 'queued';
        j.repairs++;
        j.previousIssue = reason;
        log(s, 'repair', '地编重新规划重叠物件：' + reason, j.key);
        recordSceneProgress(s, 'layout-retry', '占位物件存在冲突，地编将重新规划。', { taskKey: j.key });
      };
    throw problem(422, reason);
  }
  return scene;
}

export async function prepareLayout(p, t, { env, usesEditor, buildInEditor, onProgress, repo, refineLocalScene }) {
  const initial = await observeSceneWork(onProgress, report => initialLayout(p, t, env, usesEditor, report));
  if (typeof initial === 'function') return initial;
  const live = usesEditor ? await buildInEditor(initial) : null;
  const scene = live?.scene ?? (refineLocalScene ? refineLocalScene(initial) : initial);
  const witness = live ? { ...live.witness, scenePath: live.receipt.scenePath } :
    await observeSceneWork(onProgress, report => {
      report('rendering-layout', '正在绘制工作台首版灰盒布局图。');
      return { version: scene.version, source: 'local-layout', url: repo.saveFile(renderGrayboxOverview(scene), 'image/png') };
    });
  return completeWith((s) => {
    if (s.scene) throw problem(409, '布局期间场景版本已变化。');
    s.scene = scene;
    if (live) {
      s.engineManaged = true;
      s.engineReceipt = live.receipt;
      s.witness = live.witness;
    }
    s.grayboxWitness = witness;
    recordSceneProgress(s, 'graybox-ready', live ? '引擎已保存首版灰盒场景和目标镜头截图。' : '首版灰盒布局图已保存。', {
      taskKey: t.key, sceneVersion: scene.version,
      ...(live && { scenePath: live.receipt.scenePath, engineVersion: live.receipt.engineVersion }),
    });
    log(s, 'scene', '占位场景已就绪，可在制作期间单独调整摆放。', t.key);
  });
}
