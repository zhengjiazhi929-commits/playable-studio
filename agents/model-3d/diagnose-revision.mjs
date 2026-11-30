import { problem } from '../../core/errors.mjs';
import { artifactsFor, done } from '../../core/task-state.mjs';
import { askModel } from '../../capabilities/models/gateway.mjs';
import { modelReviewPreview } from '../../capabilities/tools/model-production/review-preview.mjs';
import { validateModel } from '../../capabilities/tools/model-production/tools.mjs';

const stages = ['concept', 'segment', 'model'];
const names = { concept: '概念图', segment: '组件拆分', model: '3D 模型' };
const clarify = (message) => problem(422, message, 'REVISION_CLARIFICATION_REQUIRED');

function checkInput(input) {
  if (typeof input.feedback !== 'string' || !input.feedback.trim() || input.feedback.length > 3000)
    throw problem(422, '请填写 1–3000 字的模型修改意见。');
  if (input.fromStage != null && !stages.includes(input.fromStage))
    throw problem(422, '返修起点须为 concept、segment 或 model。');
}

function selectedStage(stage, asset) {
  return stage === 'segment' && asset.parts.length === 1 ? 'model' : stage;
}

// Offline mode can follow an explicit instruction. A symptom such as “把手没了”
// is not proof of whether the fault is in the drawing, the split, or the mesh.
export function revisionStart(input, asset) {
  checkInput(input);
  if (input.fromStage != null) return selectedStage(input.fromStage, asset);
  const clauses = input.feedback.split(/[，。；！？,;!?\n]/).filter(
    (clause) => !/不要|不用|不需|无需|别改|别重|没问题|没错/.test(clause),
  );
  const reply = input.feedback.trim().replace(/[。.!！]$/, '').toLowerCase();
  const stageReply = {
    concept: ['概念图', '2d 图片', '2d图片', '2d图', '原画'],
    segment: ['组件拆分', '分件图', '拆件图', '拆分'],
    model: ['3d 模型', '3d模型', '模型'],
  };
  const named = stages.find((stage) => stageReply[stage].includes(reply));
  if (named) return selectedStage(named, asset);
  // An artist can answer the clarification and describe the fix in the same message.
  const declared = new Set();
  for (const clause of clauses) {
    const choice = /^(?:问题(?:最早)?(?:出现)?在|返修起点(?:是|为)|(?:请)?从)\s*(.+?)(?:阶段)?\s*(?:开始(?:返修|返工|重做)?|返修|返工|重做)?$/.exec(clause.trim().toLowerCase());
    const stage = choice && stages.find(key => stageReply[key].includes(choice[1].trim()));
    if (stage) declared.add(stage);
  }
  if (declared.size > 1) throw clarify('请指定这次返修最先要修改的一个阶段。');
  if (declared.size === 1) return selectedStage([...declared][0], asset);
  const instruction = /重做|重画|重绘|重拆|修改|修正|修复|调整|重建|重新|优化|改成|换成|改为|换为/;
  const targets = {
    concept: /概念图|原画|2\s*d\s*图/i,
    segment: /分件|拆件|切分|拆分|抠图|掩[码膜]|mask|segment/i,
    model: /模型|网格|面数|法线|转轴|枢轴|金属度|粗糙度|着色器|mesh|pivot|shader/i,
  };
  const hints = Object.keys(targets).filter((stage) => clauses.some((clause) =>
    instruction.test(clause) && targets[stage].test(clause),
  ));
  if (!hints.length && clauses.some(clause =>
    /(?:改成|换成|改为|换为)\s*(?:红|蓝|绿|黄|紫|白|黑|灰|橙|棕|粉|金|银)色/.test(clause)))
    return 'concept';
  if (hints.length !== 1)
    throw clarify('本地模式无法看图判断返修起点。问题最早出现在哪一步：概念图、拆件图还是 3D 模型？');
  return selectedStage(hints[0], asset);
}

// A technical repair can have its next generation queued while its failed
// predecessor remains in history for the retry limit. Never send it as current.
function finishedArtifacts(project, asset, stage) {
  const task = project.tasks?.find((t) => t.key === stage + ':' + asset.id);
  if (task && !done(task)) return [];
  return artifactsFor(project, stage, asset.id);
}

export function modelInputSnapshot(project, asset) {
  const parts = new Map(finishedArtifacts(project, asset, 'segment').map((file) => [file.part, file.url]));
  return {
    briefUrl: finishedArtifacts(project, asset, 'brief').at(-1)?.url,
    partUrls: Object.fromEntries(asset.parts.filter((part) => parts.has(part)).map((part) => [part, parts.get(part)])),
  };
}

export function diagnoseRevision(repo, project, asset, input, env) {
  checkInput(input);
  if (input.fromStage != null || project.mode !== 'connected') {
    const stage = revisionStart(input, asset);
    const source = input.fromStage != null ? 'artist' : 'local-instruction';
    const reason = input.fromStage === 'segment' && stage === 'model'
      ? '整体道具没有单独拆分步骤，从 3D 模型返工。'
      : (source === 'artist' ? '按美术指定从' : '按本地反馈中的明确要求从') + names[stage] + '返工。';
    return { stage, source, reason, evidence: [] };
  }
  if (!env?.STUDIO_MODEL_URL || !env.STUDIO_MODEL_KEY || !env.STUDIO_MODEL)
    throw problem(409, '视觉研判需要已配置的公司模型网关，也可以由美术指定返工起点。', 'MODEL_GATEWAY_UNAVAILABLE');
  return diagnoseConnected(repo, project, asset, input.feedback.trim(), env);
}

async function diagnoseConnected(repo, project, asset, feedback, env) {
  const candidate = asset.modelCandidate?.status === 'pending' ? asset.modelCandidate : null;
  const input = candidate?.artInputs ?? modelInputSnapshot(project, asset);
  const conceptUrl = candidate?.conceptUrl ?? finishedArtifacts(project, asset, 'concept').at(-1)?.url;
  const modelUrl = candidate?.url ?? finishedArtifacts(project, asset, 'model').at(-1)?.url;
  const images = [], evidence = new Map(), unavailable = [];
  const attach = (id, url, file, description) => {
    images.push(file);
    evidence.set(id, { id, url, description, imageNumber: images.length });
  };
  if (input.briefUrl) evidence.set('brief', {
    id: 'brief', url: input.briefUrl, description: JSON.parse(repo.file(input.briefUrl).bytes).description,
  });
  if (conceptUrl) attach('concept', conceptUrl, repo.file(conceptUrl), '当前概念图');
  for (const part of asset.parts) {
    if (!Object.hasOwn(input.partUrls, part)) continue;
    const url = input.partUrls[part];
    attach('part:' + part, url, repo.file(url), '拆件图：' + part);
  }
  if (modelUrl) {
    const bytes = repo.file(modelUrl).bytes;
    const validation = candidate?.validationUrl
      ? JSON.parse(repo.file(candidate.validationUrl).bytes)
      : validateModel(bytes, asset);
    evidence.set('validation', {
      id: 'validation', url: candidate?.validationUrl ?? modelUrl,
      description: '该 GLB 的结构检查，只能证明可读取的结构与指定独立节点。', validation,
    });
    const preview = await modelReviewPreview(bytes);
    if (preview) attach('model-preview', modelUrl, preview, preview.description);
    else unavailable.push('无法为该 GLB 生成可靠的多角度预览。');
  }
  if (!images.length) throw clarify('尚无可比对的概念图、拆件图或模型预览。请说明要改的制作要求，或指定返工起点。');
  const answer = await askModel(env, 'art',
    '根据美术反馈、制作单和随附的本版产物逐项对照，找出问题最早出现的步骤。图片按 evidence 中 imageNumber 排列，从 1 开始。' +
    '若反馈是新的设计要求，说明这属于需求修改。几何预览的限制见 description，不把概念图或结构通过当成最终外观的证据。' +
    '输出 {step,reason,evidence}，step 选 concept、segment 或 model，reason 说明观察到的差异，evidence 列出实际使用的证据 ID。' +
    '概念图问题引用 concept，拆件问题对照 concept 与相关 part，模型问题对照相关上游图与 model-preview 或确有失败的 validation。' +
    '证据不足、意见含糊、需要未显示的纹理或角度、或者用户所指并非此资产时，返回 {step:"clarify",question:"一个具体的问题"}。',
    {
      asset: { name: asset.name, description: asset.description, requirements: asset.requirements, parts: asset.parts },
      artistFeedback: feedback, candidateVersion: candidate?.version ?? null,
      evidence: [...evidence.values()], unavailable,
    }, images);
  if (answer.step === 'clarify')
    throw clarify(typeof answer.question === 'string' && answer.question.trim()
      ? answer.question.trim().slice(0, 500) : '请指出哪张图、哪个部件或哪一处外观与预期不符。');
  const ids = answer.evidence;
  if (!stages.includes(answer.step) || typeof answer.reason !== 'string' || !answer.reason.trim() ||
      !Array.isArray(ids) || ids.some((id) => !evidence.has(id)))
    throw problem(502, '3D 返修判断缺少有效的步骤、理由或证据。', 'INVALID_MODEL_OUTPUT');
  const sawConcept = ids.includes('concept');
  const sawPart = ids.some((id) => id.startsWith('part:'));
  const sawModel = ids.includes('model-preview') ||
    (ids.includes('validation') && evidence.get('validation')?.validation?.ok === false);
  const upstreamAvailable = asset.parts.length > 1 ? sawPart : sawConcept;
  const supported = answer.step === 'concept' ? sawConcept
    : answer.step === 'segment' ? sawConcept && sawPart
    : sawModel && upstreamAvailable;
  if (!supported)
    throw clarify('现有证据还不能定位问题最早出现在哪一步。请指出相关图或部件，或指定返工起点。');
  return {
    stage: answer.step, source: 'visual-agent', reason: answer.reason.trim().slice(0, 900),
    evidence: [...new Set(ids)].map((id) => ({ id, url: evidence.get(id).url })),
  };
}
