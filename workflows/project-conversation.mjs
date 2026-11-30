import { askModel } from '../capabilities/models/gateway.mjs';
import { problem } from '../core/errors.mjs';
import { newId, log } from '../core/events.mjs';
import { assertEditable, conversationFor, conversationMessage, replaceSpecLines, setInstances } from './project-workbench.mjs';

const fields = { rules: 'rules', layout: 'sceneNotes', acceptance: 'acceptance' };
const labels = { rules: '玩法规则', assets: '资产清单', layout: '场景要求', acceptance: '验收标准', scene: '地编', model: '模型返修', project: '整个项目' };
const matchNames = { reuse: '复用', review: '待人工确认候选', new: '新做' };
const states = { draft: '尚未开始制作', running: '制作中', attention: '等待处理', review: '等待场景验收', complete: '已验收' };
const question = text => /[?？]|怎么|如何|为什么|什么|哪些|多少|有没有|能否|是否|要不要|可不可以|吗[。！!\s]*$|^(?:请)?(?:查看|列出|告诉我|介绍一下)/.test(text);

function normalize(input) {
  const { target = 'project', assetKey, editableIds, allowCamera, allowLight, version } = input;
  const fromStage = input.fromStage === '' || input.fromStage == null ? undefined : input.fromStage;
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text || text.length > 3000) throw problem(422, '对话内容需填写 1–3000 字。');
  if (!Object.hasOwn(labels, target)) throw problem(422, '对话目标无效。');
  if (fromStage !== undefined && (target !== 'model' || !['concept', 'segment', 'model'].includes(fromStage)))
    throw problem(422, '请在模型返修中选择概念图、组件拆分或 3D 模型作为起点。');
  const requestId = input.requestId ?? newId();
  if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 150)
    throw problem(422, '对话请求标识无效。');
  if (assetKey !== undefined && typeof assetKey !== 'string') throw problem(422, '资产标识无效。');
  if (editableIds !== undefined && (!Array.isArray(editableIds) || editableIds.some(id => typeof id !== 'string')))
    throw problem(422, '场景实例标识无效。');
  const parts = [text, target, assetKey, editableIds, allowCamera, allowLight, version];
  if (fromStage !== undefined) parts.push(fromStage);
  const signature = JSON.stringify(parts);
  return { text, target, assetKey, editableIds, allowCamera, allowLight, version, fromStage, requestId, signature };
}

function specInstruction(input) {
  if (question(input.text)) return null;
  const match = /^(?:请)?(?:帮我)?(?:新增|增加|添加|补充|追加|记入|加入)(?:一条|一个)?(?:到)?(玩法规则|玩法|规则|场景要求|摆放要求|验收标准|验收条件)\s*[：:，,]?\s*(.+)$/s.exec(input.text);
  if (match) {
    const section = /验收/.test(match[1]) ? 'acceptance' : /场景|摆放/.test(match[1]) ? 'layout' : 'rules';
    return { section, value: match[2] };
  }
  if (Object.hasOwn(fields, input.target)) {
    const value = /^(?:请)?(?:新增|增加|添加|补充|追加|加入)(?:一条|一个)?\s*[：:，,]?\s*(.+)$/s.exec(input.text)?.[1];
    if (value) return { section: input.target, value };
  }
  return null;
}

function quantityInstruction(p, input) {
  if (question(input.text)) return null;
  const cmd = /^(?:请)?(?:把|将)?(.+?)(?:的数量|数量)?(?:改成|改为|设为|调整为|设置为)\s*(\d+|[一二两三四五六七八九十])\s*(?:个|台|张|把|件|份|套)?[。！!\s]*$/.exec(input.text);
  if (!cmd) return null;
  const matches = p.spec.assets.filter(a => a.id === cmd[1] || a.name === cmd[1] ||
    (input.assetKey === a.id && /^(它|该模型|这个模型)$/.test(cmd[1])));
  if (matches.length !== 1) return null;
  const values = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  return { asset: matches[0], quantity: Number(cmd[2]) || values[cmd[2]] || 0 };
}

function simpleAnswer(p, input) {
  const text = input.text;
  if (!question(text) && /(?:改成|改为|换成|替换|修改|删除|移除|补充|添加|新增)/.test(text)) {
    return p.status === 'draft'
      ? '已记录这项要求。本地模式还无法确定要修改哪一项规格；可以到对应规格页直接编辑，也可以明确写“补充玩法规则：…”或“把烤箱数量改为2个”。'
      : '已记录这项要求。请在对话中选择「模型返修」和具体模型，也可以在模型制作页上传手改产物。调整摆放时，请选择场景对象并发送地编意见。';
  }
  const named = p.spec.assets.filter(a => a.id === input.assetKey || text.includes(a.name));
  if (input.target === 'assets' || named.length || /资产|道具|模型|复用/.test(text)) {
    const assets = named.length ? named : p.spec.assets;
    return assets.length ? assets.map(a => {
      const status = a.output ? '正式模型已就绪' : matchNames[a.match?.status] || '等待检索';
      return a.name + ' × ' + a.instances + '，' + status + (a.match?.status === 'reuse' ? ' ' + a.match.name + ' v' + a.match.version : '');
    }).join('。') + '。' : '当前还没有已列入规格的资产。';
  }
  const section = Object.hasOwn(fields, input.target) ? input.target :
    /验收/.test(text) ? 'acceptance' : /玩法|规则/.test(text) ? 'rules' : /场景要求|布局|摆放/.test(text) ? 'layout' : null;
  if (section) {
    const values = p.spec[fields[section]] || [];
    return values.length ? '当前' + labels[section] + '\n' + values.map(v => '• ' + v).join('\n') :
      labels[section] + '尚未填写。';
  }
  if (/状态|进度|做到|哪里|接下来|情况|项目|做什么|场景|规格/.test(text) || input.target === 'scene') {
    const waiting = (p.tasks || []).filter(t => ['blocked','failed'].includes(t.status)).map(t => t.label);
    return '「' + p.title + '」' + (states[p.status] || p.status) + '。' +
      (p.sceneControl?.paused ? '地编已暂停。' : p.sceneProgress?.label || '') +
      (waiting.length ? '需要处理：' + waiting.slice(0, 4).join('、') + '。' :
       p.status === 'draft' ? (p.plannedAt ? '可核对四项规格后开始制作。' : '请先整理首轮规格。') : '');
  }
  return '已将这条消息保存在项目对话。本地模式可查询资产、规格和进度。修改规格时，可以写“补充玩法规则：…”或“添加验收标准：…”。';
}

function chatContext(p, input) {
  return {
    project: { title: p.title, brief: p.brief, status: p.status, engine: p.engine },
    spec: { ...p.spec, assets: p.spec.assets.map(a => ({
      id: a.id, name: a.name, description: a.description, instances: a.instances, parts: a.parts,
      match: { status: a.match?.status, name: a.match?.name, reason: a.match?.reason },
      modelReview: a.modelCandidate?.status,
    })) },
    scene: { progress: p.sceneProgress, control: p.sceneControl?.state, version: p.scene?.version },
    waiting: p.tasks.filter(t => ['blocked','failed'].includes(t.status)).map(t => [t.label,t.error]),
    messages: p.conversation.slice(-10).map(({ role, content }) => ({ role, content })),
    target: input.target, assetKey: input.assetKey,
  };
}

export class ProjectConversation {
  constructor(harness) {
    this.harness = harness;
    this.inflight = new Map();
  }

  async send(id, body) {
    const input = normalize(body);
    const { repo } = this.harness;
    const stored = repo.change(id, p => {
      const messages = conversationFor(p);
      const previous = messages.find(m => m.role === 'user' && m.requestId === input.requestId);
      if (previous) {
        if (previous.signature !== input.signature) throw problem(409, '该请求标识已用于另一条消息。');
        return;
      }
      if (input.target !== 'model' && input.assetKey && !p.spec.assets.some(a => a.id === input.assetKey))
        throw problem(422, '找不到所选资产。');
      messages.push(conversationMessage('user', input.text, {
        requestId: input.requestId, signature: input.signature, target: input.target,
        assetKey: input.assetKey, version: input.version, fromStage: input.fromStage,
      }));
    });
    if (stored.conversation.some(m => m.replyTo === input.requestId)) return stored;
    const key = id + '/' + input.requestId;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const job = this.reply(stored, input).finally(() => this.inflight.delete(key));
    this.inflight.set(key, job);
    return job;
  }

  async reply(p, input) {
    const harness = this.harness, id = p.id;
    const appendReply = (current, content) =>
      current.conversation.push(conversationMessage('assistant', content, { replyTo: input.requestId }));
    const write = (content, apply) => harness.repo.change(id, current => {
      if (current.conversation.some(m => m.replyTo === input.requestId)) return;
      apply?.(current);
      appendReply(current, content);
    });
    const permits = target => input.target === 'project' || input.target === target;
    const scopeReply = target => write('当前消息对象是“' + labels[input.target] + '”。请切换到“' + labels[target] + '”再发送这项修改。');
    try {
      const edit = specInstruction(input);
      if (edit && !permits(edit.section)) return scopeReply(edit.section);
      if (edit) return write('已将“' + edit.value + '”加入' + labels[edit.section] + '。', current => {
        assertEditable(current, p.spec.revision);
        const key = fields[edit.section];
        if (!current.spec[key].includes(edit.value)) replaceSpecLines(current, edit.section, [...current.spec[key], edit.value]);
        log(current, 'spec', '已按项目对话补充' + labels[edit.section] + '。');
      });
      const quantity = quantityInstruction(p, input);
      if (quantity && !permits('assets')) return scopeReply('assets');
      if (quantity && input.assetKey && input.assetKey !== quantity.asset.id)
        return write('文字中指定的模型和所选模型不同，请重新选择后提交。');
      if (quantity) return write('已将' + quantity.asset.name + '的实例数量改为 ' + quantity.quantity + '。', current => {
        assertEditable(current, p.spec.revision);
        setInstances(current, quantity.asset.id, quantity.quantity);
        log(current, 'spec', '已按项目对话修改模型数量。');
      });
      if (/^(?:请)?(?:确认规格[，,、，\s]*)?(?:启动生产|开始制作)[。！!\s]*$/.test(input.text)) {
        if (!permits('project')) return scopeReply('project');
        if (p.status !== 'draft') return write('当前项目' + (states[p.status] || p.status) + '。');
        if (!p.plannedAt) return write('请先整理并核对项目规格，再开始制作。');
        harness.start(id);
        return write('制作流程已启动。');
      }
      const control = /^(?:请)?(暂停|继续|恢复)地编(?:工作)?[。！!\s]*$/.exec(input.text);
      if (control) {
        if (!permits('scene')) return scopeReply('scene');
        const paused = control[1] === '暂停';
        const result = await harness.controlScene(id, { action: paused ? 'pause' : 'resume', requestId: 'chat-' + input.requestId });
        return write(result.sceneControl?.state === 'pausing' ? '已请求暂停，等待当前地编操作结束。' :
          result.sceneControl?.paused ? '地编已暂停。' : '地编可以继续处理场景任务。');
      }
      const movement = /^(?:请)?(?:把|将|让)(.+?)(?:往|向|朝)(?:左|右|前|后)(?:边|侧|面|方)?(?:挪|移|平移|摆)/.exec(input.text);
      if (movement && !question(input.text) && !permits('scene')) return scopeReply('scene');
      if ((input.target === 'scene' || movement) && !question(input.text)) {
        const subject = movement?.[1] || input.text;
        const named = (p.scene?.objects || []).filter(o => subject.includes(o.name) || subject.includes(o.id));
        let explicit = input.editableIds ?? (input.assetKey && p.scene?.objects.filter(o => o.assetKey === input.assetKey).map(o => o.id));
        if (!explicit && !input.allowCamera && !input.allowLight && named.length === 1) explicit = [named[0].id];
        const allowCamera = input.allowCamera === true;
        const allowLight = input.allowLight === true;
        if (movement && named.length && !named.some(o => explicit?.includes(o.id)))
          return write('文字中指定的摆放对象和当前选择不同，请选择对应的场景实例再发送。');
        if (p.scene && !explicit?.length && !allowCamera && !allowLight)
          return write('请在对话中选择要移动的场景实例，再发送调整意见。');
        const previous = p.sceneFeedback?.find(row => row.id === 'chat-' + input.requestId);
        const result = previous ? p : harness.submitSceneFeedback(id, {
          feedback: input.text, requestId: 'chat-' + input.requestId, version: input.version ?? p.scene?.version,
          ...(explicit?.length && { editableIds: explicit }), ...(allowCamera && { allowCamera: true }), ...(allowLight && { allowLight: true }),
        });
        const feedback = result.sceneFeedback.find(row => row.id === 'chat-' + input.requestId);
        return write(feedback.status === 'manual' ? '已记录地编意见，等待美术手动调整。' :
          feedback.target === 'initial' ? '已将意见加入首版场景要求。' : '已提交地编意见，等待场景任务处理。');
      }
      if (input.target === 'model') {
        const asset = p.spec.assets.find(a => a.id === input.assetKey);
        if (!asset) return write('请先选择要查看或返工的模型。');
        if (p.status === 'draft') return write('项目尚未开始制作，可以先修改资产清单中的模型要求。');
        if (asset.match?.status === 'reuse') return write(asset.name + '使用了目录中的复用模型。请在资产库管理对应版本。');
        const candidate = asset.modelCandidate;
        if (asset.match?.status !== 'new' || !candidate || !['pending','approved','adopted'].includes(candidate.status) ||
            !p.tasks.some(t => t.key === 'brief:' + asset.id))
          return write(asset.name + '当前没有可返工的模型版本。可在模型制作页查看进度。');
        if (input.version !== candidate.version)
          return write('请重新选择' + asset.name + '当前的模型 v' + candidate.version + '，再发送意见。');
        if (!question(input.text)) {
          if (input.fromStage === 'segment' && (asset.parts?.length ?? 0) < 2)
            return write('这款模型只有一个部件，没有组件拆分任务。请选择概念图或 3D 模型作为返修起点。');
          const named = p.spec.assets.filter(a => input.text.includes(a.name));
          if (named.length && !named.some(a => a.id === asset.id))
            return write('文字中提到的模型与当前选择的' + asset.name + '不同，请确认需要返工的模型。');
          const feedback = { assetKey: asset.id, feedback: input.text, fromStage: input.fromStage };
          // Save the reply in the revision transaction so a retry after a restart cannot requeue it.
          const onCommit = current => appendReply(current, '已提交' + asset.name + ' v' + candidate.version + ' 的返工意见，制作进度可在模型页查看。');
          if (candidate.status === 'pending' && !asset.productionPaused)
            return await harness.reviewModel(id, { ...feedback, version: candidate.version, decision: 'revise' }, { onCommit });
          return await harness.takeOverModel(id, {
            ...feedback, action: 'revise', expectedRevision: asset.productionRevision ?? 0,
          }, { candidateVersion: candidate.version, onCommit });
        }
      }
      if (p.mode !== 'connected') return write(simpleAnswer(p, input));
      if (p.status === 'draft' && p.plannedAt && !question(input.text) &&
          /(?:改成|改为|换成|调整|修改|补充|添加|新增|增加|改一下|改下|请将)/.test(input.text)) {
        const change = await askModel(harness.env, 'main',
          '用户明确要求修改制作前的规格。只返回一个操作。允许 {action:"append"或"replace", section:"rules"或"layout"或"acceptance", value:"具体的新条目", previous:"要替换的原条目"} 或 {action:"quantity",assetId:"已有模型ID",quantity:整数}。'
          + '只有内容、范围和目标清楚时才能修改。用户选择了特定目标时，操作必须在该范围内。其他修改或有歧义返回 {action:"clarify",answer:"问题或具体操作入口"}。勿声称已修改。',
          chatContext(p, input));
        if (change.action === 'quantity' && ['project','assets'].includes(input.target)) {
          const a = p.spec.assets.find(a => a.id === change.assetId && (!input.assetKey || input.assetKey === a.id));
          if (!a || !Number.isInteger(change.quantity)) return write('请指定模型名称和需要的实例数量。');
          return write('已将' + a.name + '的实例数量改为 ' + change.quantity + '。', current => {
            assertEditable(current, p.spec.revision);
            setInstances(current, a.id, change.quantity);
            log(current, 'spec', '已按项目对话修改模型数量。');
          });
        }
        if (['append','replace'].includes(change.action) && Object.hasOwn(fields, change.section) &&
            ['project', change.section].includes(input.target) && typeof change.value === 'string' && change.value.trim()) {
          return write('已更新' + labels[change.section] + '，新条目为“' + change.value.trim() + '”。', current => {
            assertEditable(current, p.spec.revision);
            const values = [...current.spec[fields[change.section]]];
            if (change.action === 'replace') {
              const index = values.indexOf(change.previous);
              if (index < 0 || values.lastIndexOf(change.previous) !== index) throw problem(409, '无法唯一确定要替换的原条目，请在规格页选择后编辑。');
              values[index] = change.value.trim();
            } else if (!values.includes(change.value.trim())) values.push(change.value.trim());
            replaceSpecLines(current, change.section, values);
            log(current, 'spec', '已按项目对话更新' + labels[change.section] + '。');
          });
        }
        return write(change.action === 'clarify' && typeof change.answer === 'string' && change.answer.trim()
          ? change.answer.trim().slice(0, 1500) : '请说明要修改的规格条目和期望结果。');
      }
      const answer = await askModel(harness.env, 'main',
        '你是项目工作台助手。全局回答当前用户的问题，依据实际规格、任务和对话。回复 answer 字段（中文文本）。本次调用只读，不要声称修改或执行了任何任务。若用户需要修改，指向准确的规格、模型或地编操作',
        chatContext(p, input));
      if (typeof answer.answer !== 'string' || !answer.answer.trim()) throw problem(502, '模型未返回可显示的回复。');
      return write(answer.answer.trim().slice(0, 4000));
    } catch (error) {
      if (!error.status) throw error;
      if (input.target === 'model' && error.code === 'REVISION_CLARIFICATION_REQUIRED')
        return write(error.message + '可以在对话中指定返修起点，再发送修改意见。');
      return write('此条请求尚未完成。' + error.message);
    }
  }
}
