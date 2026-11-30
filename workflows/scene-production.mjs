import { createHash } from 'node:crypto';
import { prepareLayout } from '../agents/level-design/layout.mjs';
import { runSceneAgent, verifyEngineRevision } from '../agents/level-design/edit-scene.mjs';
import { patchScene, replaceAppearance, layoutConflicts } from '../capabilities/tools/scene/tools.mjs';
import { auditScene, stageWitness, sealApproval } from '../review/scene-review.mjs';
import { problem } from '../core/errors.mjs';
import { log } from '../core/events.mjs';
import { addArtifact, assetRow, completeWith, getTask, ownsClaim, recompute } from '../core/task-state.mjs';

export class SceneProduction {
  constructor(repo, env, integration, wakeScheduler) {
    this.repo = repo;
    this.env = env;
    this.integration = integration;
    this.wakeScheduler = wakeScheduler;
    this.editorBusy = new Set();
  }

  async execute(p, t) {
    const repo = this.repo;
    const a = assetRow(p, t);
    switch (t.op) {
      case 'layout':
        return prepareLayout(p, t, {
          env: this.env,
          usesEditor: this.usesEditor(p),
          buildInEditor: (scene) =>
            this.editorRun(p, { ...p, scene }, 'build', {
              requestId: 'layout-' + p.id + '-' + (p.spec.revision || 1),
            }),
        });
      case 'place': {
        const resolved = a.output || a.match;
        if (!resolved.url) throw problem(422, '没有可用的模型版本。');
        const appearance = { modelUrl: resolved.url, assetVersion: resolved.id + '@' + resolved.version };
        let live;
        if (this.usesEditor(p)) {
          const scene = replaceAppearance(p.scene, a.id, appearance, p.scene.version);
          // The engine assigns the next local revision when it returns the observed scene.
          live = await this.editorRun(p, { ...p, scene: { ...scene, version: p.scene.version } }, 'build', {
            requestId: 'place-' + a.id + '-' + appearance.assetVersion + '-' + p.scene.version,
          }, t);
        }
        return completeWith((s, j) => {
          if (live) {
            if (s.scene.version !== p.scene.version) throw problem(409, '模型绑定期间场景已更新，请重试。');
            this.applyEngineResult(s, live);
          } else s.scene = replaceAppearance(s.scene, j.assetKey, appearance, s.scene.version);
          log(s, 'scene', '仅替换 ' + a.name + ' 的外观，保留实例位置、朝向和锚点。', j.key);
        });
      }
      case 'check': {
        auditScene(p, repo);
        const live = this.usesEditor(p) ? await this.editorRun(p, p, 'adopt', {}, t) : null;
        return completeWith((s, j) => {
          if (s.scene?.version !== p.scene.version) throw problem(409, '场景已更新，请重新执行核对。');
          if (live) this.applyEngineResult(s, live);
          this.recordSceneCheck(s, j);
        });
      }
      default:
        throw problem(403, '未知场景制作任务。');
    }
  }
  usesEditor(p) {
    return p.engineManaged ?? Boolean(p.mode === 'connected' && this.integration.engine && !p.scene);
  }
  recordSceneCheck(p, t) {
    const report = auditScene(p, this.repo);
    const conflicts = layoutConflicts(p.scene, p.spec);
    if (conflicts.length) throw problem(422, conflicts.join('；'));
    addArtifact(
      p,
      t,
      'scene-check',
      this.repo.saveFile(Buffer.from(JSON.stringify(report, null, 2)), 'application/json'),
      '场景资产逐项核对记录',
    );
  }
  async withEditor(id, work) {
    if (this.editorBusy.has(id)) throw problem(409, '该场景正在执行引擎操作，请稍后重试。');
    this.editorBusy.add(id);
    try {
      return await work();
    } finally {
      this.editorBusy.delete(id);
    }
  }
  async editorRun(snapshot, project, mode, options, claimedTask) {
    const expected = snapshot.scene?.version ?? null;
    return this.withEditor(project.id, () =>
      runSceneAgent({
        environment: this.env,
        project,
        repo: this.repo,
        mode,
        ...options,
        assertCurrent: () => {
          const current = this.repo.get(project.id);
          if (claimedTask && !ownsClaim(current, snapshot, claimedTask))
            throw problem(409, '资产制作版本已更新，请使用当前版本。');
          if ((current.scene?.version ?? null) !== expected)
            throw problem(409, '工作台场景已更新，请从最新版本重新执行。');
        },
      }),
    );
  }
  applyEngineResult(p, live) {
    p.engineManaged = true;
    p.scene = live.scene;
    p.engineReceipt = live.receipt;
    p.witness = live.witness;
    p.reviewedVersion = null;
    if (p.status === 'complete') p.status = 'review';
  }
  async editEngine(id, body) {
    const p = this.repo.get(id),
      mode = body.mode;
    if (!p.scene || p.scene.version !== body.version) throw problem(409, '请使用当前场景版本。');
    if (!['feedback', 'adopt', 'build'].includes(mode)) throw problem(400, '未知场景操作。');
    if (!['review', 'complete'].includes(p.status))
      throw problem(409, '请在模型到位并完成场景核对后提交镜头修改。');
    const { feedback, editableIds, lockedIds, allowCamera, allowLight } = body;
    if (mode === 'feedback' && (typeof feedback !== 'string' || !feedback.trim() || feedback.length > 3000))
      throw problem(400, '请提供具体的美术反馈。');
    const requestId = createHash('sha256')
      .update(
        JSON.stringify([
          id,
          p.scene.version,
          mode,
          feedback,
          editableIds,
          lockedIds,
          allowCamera,
          allowLight,
        ]),
      )
      .digest('hex');
    const live = await this.editorRun(p, p, mode, {
      feedback,
      editableIds,
      lockedIds,
      allowCamera,
      allowLight,
      requestId,
    });
    return this.repo.change(id, (current) => {
      if (current.scene?.version !== body.version) throw problem(409, '引擎操作期间工作台场景已更新。');
      this.applyEngineResult(current, live);
      this.recordSceneCheck(current, getTask(current, 'check'));
      log(
        current,
        'engine',
        mode === 'feedback'
          ? '地编已按反馈完成调整，等待美术查看新镜头。'
          : '已从引擎保存当前场景与目标镜头。',
        undefined,
        { mode, feedback, requestId },
      );
      if (mode === 'adopt')
        sealApproval(
          current,
          this.repo,
          { version: current.scene.version, witnessUrl: live.witness.url },
          { engineRequired: true },
        );
    });
  }
  manualScene(id, body) {
    if (this.editorBusy.has(id)) throw problem(409, '该场景正在执行引擎操作。');
    return this.repo.change(id, (p) => {
      if (!p.scene) throw problem(409, '场景尚未生成。');
      if (this.usesEditor(p))
        throw problem(409, '此项目由引擎保存场景，请在引擎中手调后调用 scene-agent 的 adopt。');
      const updated = patchScene(p.scene, body.version, body.changes);
      if (updated !== p.scene) {
        p.scene = updated;
        p.reviewedVersion = null;
        p.witness = null;
        const t = getTask(p, 'check');
        if (['complete', 'review'].includes(p.status)) {
          this.recordSceneCheck(p, t);
          p.status = 'review';
        } else if (t && ['blocked', 'failed'].includes(t.status)) {
          t.status = 'queued';
          t.error = null;
          recompute(p);
          this.wakeScheduler();
        }
        log(p, 'manual', '人工摆放已保存至场景 v' + p.scene.version + '。');
      }
      if (body.adopt) {
        stageWitness(p, this.repo, { ...body, version: p.scene.version });
        sealApproval(p, this.repo, { version: p.scene.version, witnessUrl: p.witness.url });
      }
    });
  }
  async approve(id, input) {
    if (typeof input === 'number') input = { version: input };
    const snapshot = this.repo.get(id);
    const seal = () =>
      this.repo.change(id, (p) => {
        if (input.image) {
          if (this.usesEditor(p)) throw problem(409, '已连接引擎的项目须使用目标镜头的原始截图。');
          stageWitness(p, this.repo, input);
        }
        sealApproval(p, this.repo, input, { engineRequired: this.usesEditor(p) });
      });
    if (!this.usesEditor(snapshot) || snapshot.status === 'complete') return seal();
    if (snapshot.scene?.version !== input.version || snapshot.witness?.source !== 'engine')
      throw problem(409, '请先获取当前引擎场景的目标镜头。');
    return this.withEditor(id, async () => {
      await verifyEngineRevision({
        environment: this.env,
        project: snapshot,
        engineVersion: snapshot.witness.engineVersion,
      });
      return seal();
    });
  }
}
