import { askModel } from '../../capabilities/models/gateway.mjs';
import { applySpatialRules } from '../../capabilities/tools/scene/spatial.mjs';
import { resolvePlacements } from './placement-intents.mjs';
import { sceneEditScope } from '../../core/tool-policy.mjs';
import { planScene } from '../../capabilities/tools/scene/tools.mjs';
import { problem } from '../../core/errors.mjs';
import { log } from '../../core/events.mjs';
import { completeWith } from '../../core/task-state.mjs';
import { sceneItemsFor } from '../planning/parse-spec.mjs';
import { renderGrayboxOverview } from '../../capabilities/tools/scene/graybox-preview.mjs';
import { observeSceneWork, recordSceneProgress } from './progress.mjs';

async function initialLayout(p, t, env, usesEditor, report) {
  const spec = p.spec;
  const initial = applySpatialRules(planScene(spec), spec);
  let scene = initial.scene;
  let placementIssues = initial.issues;
  const initialPhase = spec.spatial?.phases?.[0]?.id;
  if (initialPhase) scene.initialPhase = initialPhase;
  const scope = sceneEditScope(scene.objects, { mode: 'build' });
  try {
    if (p.mode === 'connected' && !usesEditor) {
      report('planning', '地编正在规划物体的支撑面、区域和朝向。');
      const plan = await askModel(env, 'scene',
        '按需求给出 placements 数组。每项包含真实实例 id，可选 supportId、faceTargetId、floorId、region（left/right/front/back/center）。使用场景关系，后端求解坐标。',
        {assets:scene.objects.map(({id,assetKey,name}) => ({id,assetKey,name})), notes:spec.sceneNotes,
          sceneItems:sceneItemsFor(spec), sceneRequirements:spec.sceneRequirements, spatial:spec.spatial,
          previousIssue:t.previousIssue || null});
      const proposal = resolvePlacements(scene, plan.placements, scope, spec);
      const final = applySpatialRules({ ...scene, objects: proposal.objects }, spec);
      scene = final.scene;
      placementIssues = final.issues;
    }
  } catch (error) {
    if (p.mode !== 'connected' || t.repairs >= 1 || error.code !== 'SCENE_EDIT_REJECTED') throw error;
    return (s,j) => {
      j.status = 'queued'; j.repairs++; j.previousIssue = error.message;
      recordSceneProgress(s,'layout-retry','布局请求未通过检查，地编将调整。',{taskKey:j.key});
    };
  }
  report('preparing-layout', usesEditor ? '正在整理要送入引擎的占位物件和镜头。' : '正在工作台搭建占位物件和镜头。');
  return { scene, placementIssues };
}

export async function prepareLayout(p, t, { env, usesEditor, buildInEditor, onProgress, repo, refineLocalScene }) {
  const initial = await observeSceneWork(onProgress, report => initialLayout(p, t, env, usesEditor, report));
  if (typeof initial === 'function') return initial;
  const live = usesEditor ? await buildInEditor(initial.scene) : null;
  const scene = live?.scene ?? (refineLocalScene ? refineLocalScene(initial.scene) : initial.scene);
  const witness = live ? { ...live.witness, scenePath: live.receipt.scenePath } :
    await observeSceneWork(onProgress, report => {
      report('rendering-layout', '正在绘制工作台首版灰盒布局图。');
      return { version: scene.version, source: 'local-layout', url: repo.saveFile(renderGrayboxOverview(scene), 'image/png') };
    });
  return completeWith((s, j) => {
    if (s.scene) throw problem(409, '布局期间场景版本已变化。');
    if (initial.placementIssues.length) {
      j.placementIssues = applySpatialRules(scene, p.spec).issues;
    }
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
