import { getProjectAssetCard, editProjectAssetCard } from '../../../workflows/asset-cards.mjs';
import { editSceneFloors } from '../../../workflows/scene-floors.mjs';
import { visualBinding } from '../../../capabilities/mcp/client/scene-projection.mjs';
import { problem } from '../../../core/errors.mjs';
import { log } from '../../../core/events.mjs';
import { stageWitness } from '../../../review/scene-review.mjs';
import { syncToEngine } from '../../../capabilities/mcp/client/engine-bridge.mjs';
import { exportScene } from '../../../capabilities/tools/scene/tools.mjs';
import { body, json, send } from '../http.mjs';
import { observeSceneWork, recordSceneProgress } from '../../../agents/level-design/progress.mjs';

export async function projectRoute(req, res, path, { repo, harness, env }) {
  const method = req.method;
  if (path === '/api/projects') {
    if (method === 'GET') return json(res, { projects: repo.list() });
    if (method === 'POST') return json(res, harness.create(await body(req)), 201);
  }
  const route = /^\/api\/projects\/([a-z0-9-]+)(?:\/([a-z-]+)(?:\/([^/]+))?)?$/.exec(path);
  if (route) {
    const [, id, op, key] = route;
    if (op === 'asset-card' && key) {
      if (method === 'GET') return json(res, await getProjectAssetCard(repo, id, key));
      if (method === 'PATCH') {
        const card = await editProjectAssetCard(repo, id, key, await body(req));
        harness.kick();
        return json(res, card);
      }
      throw problem(405, '模型说明卡支持 GET 和 PATCH。');
    }
    if (!op && method === 'GET') return json(res, repo.get(id));
    if (op === 'approvals' && method === 'GET') {
      repo.get(id);
      return json(res, { approvals: repo.approvals(id) });
    }
    if (op === 'context' && method === 'GET') {
      const p = repo.get(id),
        t = p.tasks.find((t) => t.key === key);
      if (!t) throw problem(404, '未找到任务。');
      return json(res, harness.context(p, t));
    }
    if (op === 'export' && method === 'GET') {
      const p = repo.get(id);
      if (!p.scene || !['review', 'complete'].includes(p.status))
        throw problem(409, '场景资产核对后可导出。');
      const zip = await exportScene({
        scene: p.scene,
        engine: p.engine,
        title: p.title,
        loadModel: (u) => repo.file(u).bytes,
      });
      return send(res, 200, zip, 'application/zip', {
        'content-disposition': 'attachment; filename="art-scene-v' + p.scene.version + '.zip"',
      });
    }
    if (method === 'POST' || method === 'PATCH') {
      const input = await body(req);
      if (method === 'PATCH' && op === 'spec') return json(res, await harness.workbench.edit(id, input));
      if (method === 'PATCH' && op === 'scene-floors' && !key) {
        const project = editSceneFloors(repo,id,input);
        harness.kick();
        return json(res,project);
      }
      if (method === 'PATCH' && op === 'scene') return json(res, harness.manualScene(id, input));
      if (method === 'POST')
        switch (op) {
          case 'plan':
            return json(res, await harness.workbench.plan(id));
          case 'conversation':
            return json(res, await harness.conversation.send(id, input));
          case 'start':
            return json(res, harness.start(id));
          case 'retry':
            return json(res, harness.retry(id, input.taskKey));
          case 'matches':
            return json(res, harness.resolve(id, input));
          case 'replacement':
            return json(res, harness.replaceFailedAsset(id, input));
          case 'model-production':
            return json(res, await harness.takeOverModel(id, input));
          case 'model-review':
            return json(res, await harness.reviewModel(id, input));
          case 'witness':
            return json(
              res,
              repo.change(id, (p) => {
                if (harness.usesEditor(p)) throw problem(409, '已连接引擎的项目请使用目标镜头原始回执。');
                stageWitness(p, repo, input);
              }),
            );
          case 'approve':
            return json(res, await harness.approve(id, input));
          case 'scene-agent':
            return json(res, await harness.editEngine(id, input));
          case 'scene-control':
            return json(res, await harness.controlScene(id, input));
          case 'scene-feedback':
            return json(res, await harness.submitSceneFeedback(id, input));
          case 'engine-sync': {
            const p = repo.get(id);
            if (!p.scene || p.scene.version !== input.version)
              throw problem(409, '请重新选择希望同步的场景版本。');
            if (harness.usesEditor(p))
              return json(res, await harness.editEngine(id, { version: input.version, mode: 'build' }));
            return json(
              res,
              await harness.withEditor(id, async () => {
                const receipt = await observeSceneWork(
                  (stage, label, details) => repo.change(id, current => recordSceneProgress(current, stage, label, details)),
                  report => syncToEngine({ environment: env, project: p, repo, report }),
                );
                const saved = repo.change(id, (current) => {
                  current.engineReceipt = receipt;
                  current.syncedBindings = {
                    engineVersion: receipt.engineVersion, sceneVersion: receipt.sceneVersion,
                    objects: p.scene.objects.map(visualBinding),
                  };
                  recordSceneProgress(current, 'synced', '编辑器已保存同步的场景。', {
                    scenePath: receipt.scenePath, sceneVersion: receipt.sceneVersion, engineVersion: receipt.engineVersion,
                  });
                  log(current, 'engine', '引擎已保存场景 v' + receipt.sceneVersion + '。');
                });
                if (saved.scene.version !== receipt.sceneVersion)
                  throw problem(409, '引擎已保存 v' + receipt.sceneVersion + '，工作台已有更新，请同步最新场景。');
                return saved;
              }),
            );
          }
        }
    }
  }
  throw problem(404, '未找到该接口。');
}
