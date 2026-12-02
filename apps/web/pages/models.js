import { $, api, at, closeDialog, errorBox, html, id, notice, readFile, showDialog, url } from '../ui.js';
import { assetCardPanel, wireAssetCard } from './asset-card.js';
import { sceneViewport } from './scene-view.js';
import { icon } from '../icons.js';
import { isCharacterAsset } from '../../../shared/character-kind.js';
import { rigPanel, wireCharacterRig } from './character-rig.js';
import { conceptViewsPanel, handleViewAction, modelInputFigures } from './concept-views.js';

const stages = {
  brief: '美术描述',
  concept: '2D 概念图',
  model: '3D 模型',
  import: '引擎导入与材质',
  review: '美术验收',
};
export { stages as modelStages };
const labels = {
  queued: '待执行',
  running: '生成中',
  waiting: '服务处理中',
  failed: '失败',
  blocked: '待处理',
  done: '已完成',
  skipped: '已跳过',
  pending: '待验收',
  paused: '已暂停',
  reuse: '已复用',
  new: '新做',
  search: '待检索',
  match: '待确认复用',
  approved: '已采用',
  adopted: '已采用手改版',
  superseded: '已替换',
  revision_requested: '已退回',
};
const sessions = new Map();
const assets = (p) => p.spec?.assets || [];
const task = (p, a, stage) => (p.tasks || []).find((t) => t.key === stage + ':' + a.id);
const files = (p, a, kind) => (p.artifacts || []).filter((f) => f.assetKey === a.id && f.kind === kind);
const current = (p, a, kind) => files(p, a, kind).findLast((f) => !f.superseded);
const partsOf = (a) =>
  (a.parts || []).map((part) => (typeof part === 'string' ? part : part.name)).filter(Boolean);
const commonPartLabels = new Map(
  Object.entries({
    body: '主体',
    main: '主体',
    whole: '整体',
    door: '门板',
    ovendoor: '炉门',
    drawer: '抽屉',
    lid: '盖子',
    wheel: '车轮',
    handle: '把手',
    tray: '托盘',
    base: '底座',
    frame: '框架',
    chassis: '底盘',
    panel: '面板',
  }),
);
function partLabel(key, a) {
  const normalized = String(key ?? '').toLowerCase();
  if (normalized === 'door' && a?.kind === 'oven') return '炉门';
  return commonPartLabels.get(normalized) || key;
}
function partSummary(a) {
  return partsOf(a)
    .map((key) => partLabel(key, a))
    .join('、');
}

const safe = (value) => html(url(value));
const tag = (state, label) =>
  '<span class="mw-tag mw-' + html(state) + '">' + html(label || labels[state] || state) + '</span>';
const empty = (title) => '<div class="mw-empty">' + html(title) + '</div>';
const action = (name, text, primary = false) =>
  '<button type="button" class="mw-btn' +
  (primary ? ' mw-primary' : '') +
  '" data-mw-action="' +
  html(name) +
  '">' +
  html(text) +
  '</button>';
const download = (src, name, text) =>
  url(src)
    ? '<a class="mw-btn" href="' + safe(src) + '" download="' + html(name) + '">' + html(text) + '</a>'
    : '';
const card = (title, meta, body) =>
  '<section class="mw-card"><header class="mw-cardhead"><h3>' +
  html(title) +
  '</h3>' +
  (meta || '') +
  '</header>' +
  body +
  '</section>';
const openButton = (a, stage, text) =>
  '<button class="mw-text" type="button" data-mw-open="' +
  html(a.id) +
  '" data-mw-to="' +
  html(stage) +
  '">' +
  html(text) +
  '</button>';
const meta = (t) => '<span class="mw-meta">' + html(t) + '</span>';
const img = (src, alt, cls = '', loading = 'eager') =>
  url(src)
    ? '<img class="' + cls + '" src="' + safe(src) + '" alt="' + html(alt) + '" loading="' + loading + '">'
    : '';
const sourceTag = (f) => f.proposalAction === 'restore' ? '历史恢复' : f.source === 'manual' ? '人工修改' : '生成版本';

function session(p) {
  if (!sessions.has(p.id))
    sessions.set(p.id, { stage: 'brief', assetId: '', fileId: '', compare: false, filter: 'all' });
  const s = sessions.get(p.id);
  const hash = typeof location === 'undefined' ? '' : location.hash;
  const segments = hash.slice(1).split('/').filter(Boolean);
  if (s.hash !== hash) {
    s.hash = hash;
    if (Object.hasOwn(stages, segments[3])) {
      s.stage = segments[3];
      try {
        s.assetId = decodeURIComponent(segments[4] || '');
      } catch {
        s.assetId = '';
      }
      Object.assign(s, { fileId: '', compare: false, filter: 'all' });
    } else if (segments.length === 3) {
      Object.assign(s, { stage: 'brief', assetId: '', fileId: '', compare: false, filter: 'all' });
    }
  }
  return s;
}
function stageState(p, a, stage) {
  if (a.match?.status === 'reuse') return 'reuse';
  if (a.match?.status === 'review') return 'match';
  if (a.match?.status !== 'new') return 'search';
  if (a.productionPaused) return 'paused';
  if (stage === 'review' && a.modelCandidate) return a.modelCandidate.status;
  return task(p, a, stage)?.status || 'queued';
}
function hasProductionGraph(p, a) {
  // Adopting an edited brief or image reopens subsequent stages, placement and the final check.
  return p.status !== 'draft' && a.match?.status === 'new' &&
    Object.keys(stages).every(stage => task(p, a, stage)) &&
    Boolean(task(p, a, 'place')) && p.tasks.some(t => t.key === 'check');
}
function hasVisualProposal(p, a, stage) {
  if (stage === 'brief') return Boolean(current(p, a, 'brief'));
  if (stage !== 'concept') return false;
  return Boolean(current(p, a, 'concept') || task(p, a, 'concept')?.scope === 'visual-proposal-only');
}
function editableDraftConcept(p, a) {
  const brief = current(p, a, 'brief'), image = current(p, a, 'concept');
  return p.status === 'draft' && Boolean(brief?.id && brief.url && image?.id && image.url);
}
function stageTag(p, a, stage) {
  if (hasVisualProposal(p, a, stage) && !hasProductionGraph(p, a)) {
    const source = a.match?.status;
    const sourceTag = source === 'new' || source === 'reuse' ? tag(source) : tag('match', '来源待核');
    const status = task(p, a, stage)?.status || 'queued';
    const file = current(p, a, stage);
    const progress = file ? tag('done', stage === 'brief' ? '描述已完成' : '已有概念图') :
      tag(status, status === 'queued' ? '已安排' : labels[status]);
    return progress + ' ' + sourceTag;
  }
  return tag(stageState(p, a, stage));
}
function stepTabs(p, s, a) {
  return (
    '<nav class="mw-steps" aria-label="模型制作步骤">' +
    Object.entries(stages)
      .map(([key, title], i) => {
        const done = a && ['done', 'skipped'].includes(task(p, a, key)?.status);
        return (
          '<button type="button" data-mw-stage="' +
          key +
          '" ' +
          (s.stage === key ? 'aria-current="step"' : '') +
          '><span class="mw-step-index' +
          (done ? ' mw-done' : '') +
          '">' +
          (done ? '✓' : i + 1) +
          '</span>' +
          title +
          '</button>'
        );
      })
      .join('') +
    '</nav>'
  );
}
function referenceStrip(p) {
  const ref = (p.references || []).find((r) => url(r.url));
  return (
    '<div class="mw-reference">' +
    (ref
      ? '<a href="' +
        safe(ref.url) +
        '" target="_blank" rel="noopener">' +
        img(ref.url, ref.name || '项目风格参考图') +
        '</a>'
      : '') +
    '<div><strong>本批共用的风格参考</strong><p>' +
    html(p.styleVersion || '项目默认风格') +
    (ref?.name ? ' · ' + html(ref.name) : '') +
    '</p></div>' +
    ((p.references || []).length > 1 ? '<span class="mw-meta">' + p.references.length + ' 张</span>' : '') +
    '</div>'
  );
}
function assetStatusNote(p, a, stage) {
  const t = task(p, a, stage);
  if (a.productionPaused) return '已暂停此资产，可原样继续或提交修改。';
  if (t?.error) return t.error;
  if (stage === 'model' && a.conceptViews && a.conceptViews.status !== 'automatic' &&
      (a.conceptViews.status !== 'confirmed' || a.conceptViews.baseArtifactId !== current(p, a, 'concept')?.id))
    return '生成 3D 模型前，这件资产正在等待确认建模视角。';
  if (a.match?.status !== 'new') return a.match?.reason || '等待检索项目资产目录。';
  if (t?.status === 'waiting') return '生成任务已提交，正在等待服务返回产物。';
  if (t?.status === 'running') return '正在执行' + (t.label || stages[stage]) + '。';
  if (t?.status === 'queued') return '等待制作任务执行。';
  return '';
}
function gallery(p, rows, s) {
  const counts = { all: rows.length, ready: rows.filter((a) => current(p, a, 'concept')).length };
  const filters = [
    ['all', '全部', counts.all],
    ['ready', '已有图', counts.ready],
    ['waiting', '待生成', counts.all - counts.ready],
  ];
  const shown = rows.filter(
    (a) => s.filter === 'all' || Boolean(current(p, a, 'concept')) === (s.filter === 'ready'),
  );
  return (
    '<section><header class="mw-gallery-head"><h3>模型图库 <small>' +
    rows.length +
    ' 个模型</small></h3><div class="mw-switch">' +
    filters
      .map(
        ([key, title, count]) =>
          '<button data-mw-filter="' +
          key +
          '" aria-pressed="' +
          (key === s.filter) +
          '">' +
          title +
          ' ' +
          count +
          '</button>',
      )
      .join('') +
    '</div></header>' +
    (shown.length
      ? '<div class="mw-gallery">' +
        shown
          .map((a, index) => {
            const all = files(p, a, 'concept'),
              f = current(p, a, 'concept');
            return (
              '<article class="mw-gallery-card"><button class="mw-gallery-image" data-mw-open="' +
              html(a.id) +
              '" data-mw-to="concept" aria-label="查看' +
              html(a.name) +
              '的概念图">' +
              (f
                ? img(f.url, a.name + '概念图', '', index < 6 ? 'eager' : 'lazy') +
                  '<span class="mw-version">v' +
                  (all.indexOf(f) + 1) +
                  '</span>'
                : '<span>等待生成概念图</span>') +
              '</button>' +
              '<div class="mw-gallery-caption"><div class="mw-line"><strong>' +
              html(a.name) +
              '</strong>' +
              stageTag(p, a, 'concept') +
              '</div><p>' +
              html(a.description || partSummary(a)) +
              '</p></div><footer>' +
              openButton(a, 'concept', f
                ? (hasProductionGraph(p, a) || editableDraftConcept(p, a) ? '查看 / 改稿' : '查看概念图')
                : '查看任务') +
              meta(all.length + ' 个版本') +
              '</footer></article>'
            );
          })
          .join('') +
        '</div>'
      : empty('此筛选下没有模型。')) +
    '</section>'
  );
}
function batchTable(p, rows, s) {
  const finished = rows.filter((a) => ['done', 'skipped'].includes(task(p, a, s.stage)?.status) ||
    (s.stage === 'brief' && !hasProductionGraph(p, a) && current(p, a, 'brief'))).length;
  return card(
    s.stage === 'brief' ? '本批描述生成进度' : stages[s.stage] + '进度',
    '<div class="mw-progress"><progress max="' +
      Math.max(1, rows.length) +
      '" value="' +
      finished +
      '"></progress><span>' +
      finished +
      ' / ' +
      rows.length +
      ' 已完成</span></div>',
    rows.length
      ? '<div class="mw-scroll"><table class="mw-table"><thead><tr><th>模型</th><th>' +
          (s.stage === 'brief' ? '美术描述 / 制作要求' : '制作要求') +
          '</th><th>状态</th><th>操作</th></tr></thead><tbody>' +
          rows
            .map((a) => {
              const brief = s.stage === 'brief' && current(p, a, 'brief');
              const active = ['queued', 'running', 'waiting'].includes(task(p, a, s.stage)?.status);
              const readOnlyBrief = s.stage === 'brief' && !hasProductionGraph(p, a);
              const pause =
                !readOnlyBrief && (a.productionPaused || active)
                  ? '<button class="mw-text" data-mw-toggle-asset="' +
                    html(a.id) +
                    '">' +
                    (a.productionPaused ? '继续' : '暂停此项') +
                    '</button>'
                  : '';
              return (
                '<tr><td><span class="mw-asset-name"><i>' +
                icon('cube') +
                '</i><strong>' +
                html(a.name) +
                '</strong></span></td><td class="mw-cell-description"><span ' +
                (brief ? 'data-mw-brief="' + safe(brief.url) + '"' : '') +
                '>' +
                html(a.description || partSummary(a) || '等待生成') +
                '</span></td><td>' +
                stageTag(p, a, s.stage) +
                '</td><td>' +
                '<div class="mw-row-actions">' +
                openButton(a, s.stage, readOnlyBrief ? '查看描述' : '查看' + (s.stage === 'review' ? '验收' : ' / 修改')) +
                pause +
                '</div></td></tr>'
              );
            })
            .join('') +
          '</tbody></table></div>'
      : empty('本批暂无新做模型。'),
  );
}
function overview(p, s) {
  const rows = assets(p),
    production = rows.filter(a => a.match?.status === 'new' || hasVisualProposal(p, a, s.stage));
  const others = rows.filter((a) => !production.includes(a));
  return (
    '<div class="mw-path">' +
    icon('folder') +
    '项目内容 <span>/</span> 3D 模型制作 <span>/</span> 全部资产</div><div class="mw-heading"><div><h1>' +
    stages[s.stage] +
    '</h1><p>' +
    {
      brief: '统一查看本批模型的制作要求与描述进度。',
      concept: '打开模型图片，查看生成依据、修改外观或比较历史版本。',
      model: '核对每个模型使用的图片，预览 GLB 或上传 Blender 手改模型。',
      import: '查看模型文件的材质与节点校验，以及目标引擎的场景回执。',
      review: '核对候选模型外观，采用或提交返工意见。',
    }[s.stage] +
    '</p></div>' +
    (s.stage === 'concept'
      ? '<a class="mw-btn" href="#/p/' + id(p.id) + '/models/sprites">2D 游戏素材 · ' +
          (p.gameSprites?.length || 0) + '</a>'
      : '') +
    '</div>' +
    stepTabs(p, s) +
    referenceStrip(p) +
    (!rows.length
      ? empty(
          p.status === 'draft'
            ? '启动项目生产后，规划 Agent 将解析需要制作的模型。'
            : '解析需求后，此处将显示项目的模型清单。',
        )
      : s.stage === 'concept'
        ? gallery(p, production, s)
        : batchTable(p, production, s)) +
    (others.length
      ? card(
          '复用与检索',
          meta(others.length + ' 个模型'),
          '<div class="mw-list">' +
            others
              .map(
                (a) =>
                  '<div><strong>' +
                  html(a.name) +
                  '</strong>' +
                  tag(stageState(p, a, s.stage)) +
                  openButton(a, s.stage, a.match?.status === 'review' ? '确认匹配' : '查看模型') +
                  '</div>',
              )
              .join('') +
            '</div>',
        )
      : '')
  );
}
function lookupPanel(p, a) {
  const m = a.match || {};
  if (m.status === 'reuse') {
    return card(
      '已复用资产',
      tag('reuse'),
      '<div class="mw-pad"><h4>' +
        html(m.name || a.name) +
        '</h4><p>' +
        html(m.reason) +
        '</p><p>' +
        html((a.output?.id || m.id || '') + ' · v' + (a.output?.version ?? m.version ?? '—')) +
        '</p>' +
        download(a.output?.url || m.url, a.name + '.glb', '下载复用模型') +
        '</div>' +
        (url(a.output?.url || m.url) ? modelCanvas(a.output?.url || m.url) : ''),
    );
  }
  if (m.status !== 'review')
    return card('资产检索', tag('search'), empty(m.reason || '等待规划 Agent 完成检索。'));
  return card(
    '确认资产匹配',
    tag('match'),
    '<div class="mw-pad"><p>' +
      html(m.reason || '请选择可复用的目录版本，或确认新做。') +
      '</p>' +
      (m.candidates || [])
        .map(
          (c, i) =>
            '<div class="mw-option"><div><strong>' +
            html(c.name) +
            ' · v' +
            html(c.version) +
            '</strong><p>' +
            html([c.description, ...(c.unknown || [])].filter(Boolean).join(' · ')) +
            '</p></div><button type="button" class="mw-btn" data-mw-match="' +
            i +
            '">复用此版本</button></div>',
        )
        .join('') +
      action('new', '确认新做') +
      '</div>',
  );
}
function detailHeader(p, a, s) {
  const newWork = a.match?.status === 'new' && task(p, a, 'brief');
  const canControl = ['brief', 'concept'].includes(s.stage) ? hasProductionGraph(p, a) : newWork;
  return (
    '<div class="mw-detail-top"><button data-mw-back type="button" class="mw-text">‹ 全部资产</button><label>切换资产 <select data-mw-asset aria-label="切换模型资产">' +
    assets(p)
      .map(
        (o) =>
          '<option value="' +
          html(o.id) +
          '" ' +
          (o.id === a.id ? 'selected' : '') +
          '>' +
          html(o.name) +
          '</option>',
      )
      .join('') +
    '</select></label></div>' +
    '<div class="mw-heading"><div><div class="mw-line"><h1>' +
    html(a.name) +
    '</h1>' +
    stageTag(p, a, s.stage) +
    '</div><p>' +
    html(a.description || partSummary(a)) +
    '</p></div>' +
    (canControl
      ? action(a.productionPaused ? 'resume' : 'pause', a.productionPaused ? '原样继续' : '暂停此资产')
      : '') +
    '</div>' +
    (newWork ? stepTabs(p, s, a) : '')
  );
}
function briefPanel(p, a) {
  const f = current(p, a, 'brief'),
    refs = p.references || [];
  return card(
    '美术描述',
    meta(f ? 'v' + (files(p, a, 'brief').indexOf(f) + 1) + ' · ' + sourceTag(f) : '待生成'),
    '<div class="mw-brief-split"><div class="mw-pad mw-ref-grid"><h4>项目风格参考</h4>' +
      (refs.length
        ? refs
            .map(
              (r) =>
                '<figure>' +
                img(r.url, r.name || '风格参考') +
                '<figcaption>' +
                html(r.name || p.styleVersion) +
                '</figcaption></figure>',
            )
            .join('')
        : '<p>暂无参考图</p>') +
      '</div><div class="mw-pad"><h4>制作要求</h4><p class="mw-prose" ' +
      (f ? 'data-mw-brief="' + safe(f.url) + '"' : '') +
      '>' +
      html(f ? '读取描述…' : a.description || '等待生成美术描述。') +
      '</p><h4>独立组件</h4>' +
      partTags(a) +
      (f && hasProductionGraph(p, a) ? '<div class="mw-tools">' + action('edit-brief', '修改美术描述') + '</div>' : '') +
      '</div></div>',
  );
}
function partTags(a) {
  return (
    '<div class="mw-chips">' +
    partsOf(a)
      .map((part) => '<span title="' + html(part) + '">' + html(partLabel(part, a)) + '</span>')
      .join('') +
    '</div>'
  );
}
function imagePanel(p, a, s, services) {
  const list = files(p, a, 'concept');
  const active = current(p, a, 'concept');
  const selected = list.find((f) => f.id === s.fileId) || active || list.at(-1);
  const other = active && active.id !== selected?.id ? active : list.findLast((f) => f.id !== selected?.id);
  const comparable = selected && other;
  const draftEdit = editableDraftConcept(p, a);
  const title = '2D 概念图';
  const productionControls = hasProductionGraph(p, a);
  const versionOf = file => file.version ?? list.indexOf(file) + 1;
  const controls = comparable ? action('compare', s.compare ? '单图查看' : '并排对比') : meta(list.length + ' 个版本');
  const proposalActions = selected?.id === active?.id
    ? action('proposal-upload', '上传手改图') + action('proposal-feedback', '提出修改', true)
    : action('proposal-restore', '恢复为新版本', true);
  function figure(file) {
    const selectedLabel = file.reviewStatus === 'pending' && !productionControls ? ' · 待美术确认' : ' · 当前采用';
    return (
      '<figure class="mw-art"><span class="mw-version">v' +
      versionOf(file) +
      (file.id === active?.id ? selectedLabel : ' · 历史版本') +
      '</span>' +
      img(file.url, a.name + ' · ' + title) +
      '</figure>'
    );
  }
  const brief = current(p, a, 'brief');
  return card(
    title,
    draftEdit ? '<div class="mw-tools">' + controls + proposalActions + '</div>' : controls,
    (selected
        ? '<div class="' +
          (s.compare && comparable ? 'mw-compare' : 'mw-canvas-split') +
          '">' +
          (s.compare && comparable
            ? figure(other) + figure(selected)
            : figure(selected) +
              '<aside class="mw-side"><h4>生成依据</h4>' +
              (brief ? '<p data-mw-brief="' + safe(brief.url) + '">读取美术描述…</p>' : '') +
              '<h4>模型结构要求</h4>' +
              partTags(a) +
              '</aside>') +
          '</div>'
        : empty('当前还没有可查看的概念图。')) +
      (list.length
        ? '<div class="mw-history"><strong>版本记录</strong>' +
          list
            .map(
              (f) =>
                '<button type="button" data-mw-file="' +
                html(f.id) +
                '" aria-pressed="' +
                (f.id === selected?.id) +
                '">' +
                img(f.url, '') +
                '<span>v' +
                versionOf(f) +
                '<small>' +
                html(sourceTag(f)) +
                '</small></span></button>',
            )
            .join('') +
          '</div>'
        : '') +
      (selected
        ? '<footer class="mw-footer">' +
          download(
            selected.url,
            a.name + '-v' + versionOf(selected),
            '下载原图',
          ) +
          (!productionControls ? '' : active && selected.id === active.id
            ? action('edit-image', '上传手改图') + action('regenerate', '反馈并重新生成', true)
            : active
              ? action('restore-image', '采用此历史图', true)
              : '') +
          '</footer>'
        : '') + conceptFeedback(p, a),
  ) + conceptViewsPanel(p, a, selected, active, draftEdit || productionControls, services);
}
function conceptFeedback(p, a) {
  const entries = (p.conceptProposalFeedback || []).filter(entry => entry.assetKey === a.id);
  if (!entries.length) return '';
  return '<section class="mw-pad"><h4>修改意见</h4><ol class="mw-log">' + entries.reverse().map(entry =>
    '<li><div><strong>针对概念图 v' + html(entry.baseVersion) + '</strong>' +
    meta(at(entry.createdAt)) + '</div><p class="mw-prose">' + html(entry.feedback) + '</p>' +
    (entry.status === 'pending' ? tag('queued', '待处理') : '') + '</li>'
  ).join('') + '</ol></section>';
}
function modelCanvas(src) {
  return '<div class="mw-model-canvas scene-preview" data-mw-canvas="' + safe(src) + '"></div>';
}
function modelFiles(p, a) {
  const list = files(p, a, 'model');
  const src = a.output?.url;
  if (src && !list.some((f) => f.url === src))
    list.push({ id: 'adopted-output', url: src, source: 'manual' });
  return list;
}
function modelSource(p, a) {
  return (
    a.output?.url ||
    current(p, a, 'model')?.url ||
    (a.modelCandidate?.status === 'pending' ? a.modelCandidate.url : '')
  );
}
function canReplace(p, a) {
  const tasks = (p.tasks || []).filter((t) => t.role === 'art' && t.assetKey === a.id);
  return (
    !a.productionPaused &&
    tasks.some((t) => t.op !== 'review' && ['failed', 'blocked'].includes(t.status)) &&
    !tasks.some((t) => ['running', 'waiting'].includes(t.status))
  );
}
function modelPanel(p, a, s) {
  const list = modelFiles(p, a),
    src = modelSource(p, a);
  const selected = list.find((f) => f.id === s.fileId) || list.findLast((f) => f.url === src);
  const fileUrl = selected?.url || src;
  const concept = current(p, a, 'concept');
  const sources = modelInputFigures(p, a, selected, fileUrl ? null : concept);
  const version = selected ? list.indexOf(selected) + 1 : a.modelCandidate?.version;
  return (
    card(
      '3D 模型预览',
      meta(fileUrl ? 'GLB' + (version ? ' · v' + version : '') : '等待产物'),
      (fileUrl
        ? '<div class="mw-canvas-split">' +
          modelCanvas(fileUrl) +
          '<aside class="mw-side"><h4>建模输入</h4>' +
          (sources || '<p>此版本未记录来源图。</p>') +
          '<h4>模型结构要求</h4>' +
          partTags(a) +
          '</aside></div>'
        : (sources ? '<div class="mw-pad"><h4>待建模的图片</h4><div class="mw-view-grid">' +
            sources + '</div></div>' : '') +
          empty(assetStatusNote(p, a, 'model') || '等待模型文件。')) +
        (list.length > 1
          ? '<div class="mw-history"><strong>模型版本</strong>' +
            list
              .map(
                (f, i) =>
                  '<button data-mw-file="' +
                  html(f.id) +
                  '" aria-pressed="' +
                  (f.id === selected?.id) +
                  '">v' +
                  (i + 1) +
                  (f.url === src ? ' · 当前' : '') +
                  '</button>',
              )
              .join('') +
            '</div>'
          : '') +
        (src && selected?.url === src && current(p, a, 'model')
          ? '<footer class="mw-footer">' + action('regenerate', '反馈并重新生成') + '</footer>'
          : ''),
    ) +
    (src && src === fileUrl ? assetCardPanel(src) : '') +
    (!isCharacterAsset(a) && (fileUrl || canReplace(p, a))
      ? card(
          '用 Blender 修改',
          meta('GLB'),
          '<div class="mw-pad"><p>下载模型后可在 Blender 中调整网格、材质或转轴。上传时会核对规格要求的模型节点。</p><div class="mw-tools">' +
            download(fileUrl, a.name + (version ? '-v' + version : '') + '.glb', '下载 GLB') +
            (src || canReplace(p, a) ? action('upload-model', '上传并采用手改 GLB', true) : '') +
            '</div></div>',
        )
      : '')
  );
}
function reportUrl(p, a) {
  const lastDecision = a.modelReviewHistory?.at(-1);
  return (
    (a.modelCandidate?.status === 'adopted' && lastDecision?.manualValidationUrl) ||
    current(p, a, 'validation')?.url ||
    (a.modelCandidate?.status === 'pending' ? a.modelCandidate.validationUrl : '')
  );
}
function enginePanel(p, a) {
  const placed = (p.scene?.objects || []).filter(
    (o) => o.assetKey === a.id && a.output?.url && o.modelUrl === a.output.url,
  );
  const receipt = p.engineReceipt;
  const synced =
    receipt &&
    ((p.engineManaged && p.scene?.version === receipt.sceneVersion && placed.length) ||
      (p.syncedBindings?.engineVersion === receipt.engineVersion &&
        placed.some((o) =>
          p.syncedBindings?.objects?.some((b) => b.id === o.id && b.modelUrl === o.modelUrl),
        )));
  const engine = { cocos: 'Cocos Creator', unity: 'Unity' }[p.engine] || p.engine || '项目引擎';
  return card(
    '目标引擎导入',
    meta(engine),
    '<div class="mw-pad">' +
      (synced
        ? '<strong>已保存到目标引擎</strong><p>' +
          html(receipt.scenePath) +
          ' · ' +
          html(receipt.engineVersion) +
          '</p>'
        : '<p>' +
          (placed.length
            ? '工作台场景已绑定该模型。当前没有对应的目标引擎回执。'
            : '模型采用并替换场景占位后，可在地编工作台查看目标引擎回执。') +
          '</p>') +
      '<a class="mw-text" href="#/p/' +
      id(p.id) +
      '/scene">查看地编工作台 ›</a></div>',
  );
}
function validationPanel(p, a) {
  const src = reportUrl(p, a),
    glb = modelSource(p, a);
  return (
    card(
      '结构与材质校验',
      src ? download(src, a.name + '-validation.json', '下载校验报告') : meta('等待校验'),
      src
        ? '<div class="mw-pad" data-mw-report="' + safe(src) + '">正在读取校验报告…</div>'
        : empty(task(p, a, 'import')?.error || '模型通过 GLB 检查后显示模型节点、材质和可渲染网格记录。'),
    ) +
    (glb && src
      ? card(
          'GLB 材质绑定',
          meta('模型文件内的实际材质'),
          '<div data-mw-materials="' + safe(glb) + '" class="mw-materials">正在读取材质槽…</div>',
        )
      : '') +
    enginePanel(p, a)
  );
}
function validationBody(report, a) {
  const e = report.evidence || {};
  return (
    '<div class="mw-line"><strong>' +
    html(e.format || 'GLB') +
    '</strong>' +
    tag(report.ok ? 'done' : 'failed', report.ok ? '结构通过' : '待修复') +
    '</div>' +
    '<dl class="mw-stats">' +
    [
      ['节点', e.nodeCount],
      ['网格', e.meshCount],
      ['材质', e.materialCount],
      ['几何图元', e.primitiveCount],
      ['外部引用', e.externalReferences],
    ]
      .map(([k, v]) => '<div><dt>' + k + '</dt><dd>' + html(v ?? '—') + '</dd></div>')
      .join('') +
    '</dl>' +
    ((e.parts || []).length
      ? '<h4>独立模型节点</h4><div class="mw-scroll"><table class="mw-table"><thead><tr><th>规格要求</th><th>模型节点</th><th>节点索引</th></tr></thead><tbody>' +
        e.parts
          .map(
            (row) =>
              '<tr><td>' +
              html(partLabel(row.required, a)) +
              '</td><td>' +
              html(row.node) +
              '</td><td>' +
              html(row.nodeIndex ?? '—') +
              '</td></tr>',
          )
          .join('') +
        '</tbody></table></div>'
      : '') +
    ((report.issues || []).length ? '<p class="mw-error">' + html(report.issues.join('；')) + '</p>' : '')
  );
}
function reviewPanel(p, a) {
  const c = a.modelCandidate,
    pending = c?.status === 'pending' && !a.productionPaused && task(p, a, 'review')?.status === 'blocked';
  const src = a.output?.url || (c?.status === 'pending' ? c.url : '');
  const history = [...(a.modelReviewHistory || [])].reverse();
  return (
    card(
      '模型外观验收',
      tag(stageState(p, a, 'review')),
      (src
        ? '<div class="mw-canvas-split">' +
          modelCanvas(src) +
          '<aside class="mw-side"><h4>验收依据</h4>' +
          (c?.conceptUrl ? img(c.conceptUrl, '候选模型对应的概念图', 'mw-source-image') : '') +
          '<p>对照原图检查颜色、材质表现及需要独立控制的部件。</p>' +
          partTags(a) +
          (c?.version ? '<p>候选版本 v' + html(c.version) + '</p>' : '') +
          '</aside></div>'
        : empty('模型通过结构校验后，将在这里等待美术确认。')) +
        (pending
          ? '<footer class="mw-footer">' +
            action('revision', '反馈返工') +
            action('upload-model', '上传手改 GLB') +
            action('approve', '采用模型', true) +
            '</footer>'
          : a.productionPaused && c?.status === 'pending'
            ? '<footer class="mw-footer">' + action('resume', '原样继续后验收') + '</footer>'
            : ''),
    ) +
    (history.length
      ? card(
          '验收与返工记录',
          meta(history.length + ' 条'),
          '<ol class="mw-log">' +
            history
              .map(
                (row) =>
                  '<li><div><strong>' +
                  (row.version ? 'v' + html(row.version) + ' · ' : '') +
                  html(
                    { approve: '采用模型', adopt: '采用手改模型', revise: '反馈返工' }[row.decision] ||
                      row.decision,
                  ) +
                  '</strong>' +
                  meta(at(row.decidedAt)) +
                  '</div>' +
                  (row.feedback ? '<p>' + html(row.feedback) + '</p>' : '') +
                  (row.diagnosis?.reason ? '<p>' + html(row.diagnosis.reason) + '</p>' : '') +
                  '</li>',
              )
              .join('') +
            '</ol>',
        )
      : '')
  );
}
function content(p, s, services) {
  const a = assets(p).find((item) => item.id === s.assetId);
  if (!a) return overview(p, s);
  const heading = detailHeader(p, a, s);
  if (hasVisualProposal(p, a, s.stage) && !hasProductionGraph(p, a)) {
    const proposal = s.stage === 'brief' ? briefPanel(p, a) : imagePanel(p, a, s, services);
    return heading + proposal + '<a class="mw-text" href="#/p/' + id(p.id) +
      '/assets">查看资产清单与检索结果</a>';
  }
  const character = s.stage === 'model' && isCharacterAsset(a);
  if (a.match?.status !== 'new') return heading + (character ? rigPanel() : '') + lookupPanel(p, a) +
    (s.stage === 'concept' ? conceptViewsPanel(p, a, null, null, false, services) : '') +
    (s.stage === 'model' && a.match?.status === 'reuse' && a.match.url ? assetCardPanel(a.output?.url || a.match.url) : '');
  const t = task(p, a, s.stage);
  const retry = t && t.op !== 'review' && ['failed', 'blocked'].includes(t.status) && !a.productionPaused;
  const message = assetStatusNote(p, a, s.stage);
  const panel = {
    brief: briefPanel,
    concept: imagePanel,
    model: modelPanel,
    import: validationPanel,
    review: reviewPanel,
  }[s.stage];
  return (
    heading +
    (character ? rigPanel() : '') +
    panel(p, a, s, services) +
    (message
      ? '<aside class="mw-status"><span>' +
        html(message) +
        '</span>' +
        (retry ? action('retry', '重试任务') : '') +
        (s.stage === 'model' && a.conceptViews && a.conceptViews.status !== 'automatic' ?
          openButton(a, 'concept', '查看建模视角') : '') +
        (canReplace(p, a) && s.stage !== 'model' ? action('upload-model', '提交人工模型') : '') +
        '</aside>'
      : '')
  );
}
export function modelHTML(p, state, services = {}) {
  const s = session(p);
  mergeState(s, state);
  return (
    '<section class="model-workspace" data-model-workspace aria-label="3D 模型制作">' +
    content(p, s, services) +
    '</section>'
  );
}

const jsonFiles = new Map();
function cachedFile(src) {
  const key = url(src);
  if (!key) return Promise.reject(new Error('文件地址无效。'));
  if (!jsonFiles.has(key)) {
    if (jsonFiles.size > 100) jsonFiles.delete(jsonFiles.keys().next().value);
    jsonFiles.set(
      key,
      api(key).catch((err) => {
        jsonFiles.delete(key);
        throw err;
      }),
    );
  }
  return jsonFiles.get(key);
}
// Derive GLB slots from the delivered model, alongside the server's validation
// receipt. Renderer material names can differ from the original glTF names.
const materialFiles = new Map();
async function readMaterials(src) {
  const response = await fetch(src);
  if (!response.ok) throw new Error('无法读取模型文件。');
  const buffer = await response.arrayBuffer();
  const view = new DataView(buffer);
  if (
    buffer.byteLength < 20 ||
    view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 ||
    view.getUint32(16, true) !== 0x4e4f534a
  )
    throw new Error('文件缺少 GLB 2.0 模型信息。');
  const length = view.getUint32(12, true);
  if (length > buffer.byteLength - 20) throw new Error('模型信息不完整。');
  const doc = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 20, length)));
  const materials = doc.materials || [],
    rows = [];
  for (const [nodeIndex, node] of (doc.nodes || []).entries()) {
    const mesh = doc.meshes?.[node.mesh];
    if (!mesh) continue;
    const used = new Set((mesh.primitives || []).map((primitive) => primitive.material));
    for (const materialIndex of used) {
      const mat = materials[materialIndex];
      const pbr = mat?.pbrMetallicRoughness || {};
      const maps = [
        [pbr.baseColorTexture, '基础色'],
        [pbr.metallicRoughnessTexture, '金属 / 粗糙度'],
        [mat?.normalTexture, '法线'],
        [mat?.occlusionTexture, '遮蔽'],
        [mat?.emissiveTexture, '自发光'],
      ];
      rows.push({
        node: node.name || mesh.name || '节点 ' + nodeIndex,
        material: mat ? mat.name || '材质 ' + materialIndex : '未绑定',
        maps:
          maps
            .filter(([map]) => Number.isInteger(map?.index))
            .map(([, label]) => label)
            .join('、') || '无',
      });
    }
  }
  return rows;
}
function materialBindings(src) {
  if (!materialFiles.has(src)) {
    if (materialFiles.size >= 12) materialFiles.delete(materialFiles.keys().next().value);
    materialFiles.set(
      src,
      readMaterials(src).catch((err) => {
        materialFiles.delete(src);
        throw err;
      }),
    );
  }
  return materialFiles.get(src);
}
function materialTable(rows) {
  if (!rows.length) return empty('此模型没有可识别的材质槽。');
  return (
    '<div class="mw-scroll"><table class="mw-table"><thead><tr><th>模型节点</th><th>绑定材质</th><th>贴图通道</th></tr></thead><tbody>' +
    rows
      .map(
        (row) =>
          '<tr><td>' +
          html(row.node) +
          '</td><td>' +
          html(row.material) +
          '</td><td>' +
          html(row.maps) +
          '</td></tr>',
      )
      .join('') +
    '</tbody></table></div>'
  );
}
function formBody(body, label) {
  return (
    '<form class="mw-dialog"><div class="mw-form-fields">' +
    body +
    '</div><p data-error role="alert" class="mw-error" hidden></p>' +
    '<footer><button type="button" class="mw-btn" data-mw-cancel>取消</button><button type="submit" class="mw-btn mw-primary">' +
    html(label) +
    '</button></footer></form>'
  );
}
function setRoute(s, p) {
  const sections = location.hash.slice(1).split('/').filter(Boolean);
  if (sections[0] !== 'p' || sections[1] !== id(p.id) || !sections[2]) return;
  const route =
    '#/p/' + id(p.id) + '/' + sections[2] + '/' + s.stage + (s.assetId ? '/' + id(s.assetId) : '');
  if (route !== location.hash) {
    s.hash = route;
    location.hash = route;
  }
}
function mergeState(s, incoming) {
  if (!incoming || typeof incoming !== 'object') return;
  if (Object.hasOwn(stages, incoming.stage)) s.stage = incoming.stage;
  if (typeof incoming.assetId === 'string') s.assetId = incoming.assetId;
  for (const key of ['fileId', 'filter'])
    if (typeof incoming[key] === 'string') s[key] = incoming[key];
  if (typeof incoming.compare === 'boolean') s.compare = incoming.compare;
}
export function wireModels(initial, refresh, state = {}, services = {}) {
  const host = $('[data-model-workspace]');
  const s = session(initial),
    dialog = $('#viewer');
  if (!host) return { dirty: () => false, destroy() {}, snapshot: () => ({ ...s }) };
  mergeState(s, state);
  let live = initial,
    dead = false,
    busy = false,
    ownsDialog = false,
    deferredRefresh = false;
  const views = [];
  let calibration = null, rig = null,
    drag = false,
    lastViewInput = 0;
  const base = '/api/projects/' + id(initial.id);
  const selectedAsset = () => assets(live).find((a) => a.id === s.assetId);
  const post = (endpoint, data) => api(base + '/' + endpoint, 'POST', data);
  function control(a, op, details = {}) {
    return post('model-production', {
      assetKey: a.id,
      expectedRevision: a.productionRevision ?? 0,
      action: op,
      ...details,
    });
  }
  // Keep a successful pause when a subsequent upload or revision fails. The
  // artist can correct the form against that revision or resume from the page.
  async function takeOver(a, op, details) {
    let target = a;
    if (!target.productionPaused) {
      live = await control(target, 'pause');
      target = assets(live).find((row) => row.id === a.id);
      deferredRefresh = true;
    }
    return control(target, op, details);
  }
  function showFiles() {
    const panel = $('[data-size-card]', host);
    calibration = panel ? wireAssetCard(panel, live.id, selectedAsset().id) : null;
    const character = $('[data-character-rig]', host);
    if (character) rig = wireCharacterRig(character, live.id, selectedAsset(), refresh);
    host.querySelectorAll('[data-mw-brief]').forEach((node) => {
      cachedFile(node.dataset.mwBrief)
        .then((file) => {
          if (node.isConnected) node.textContent = file.description || '此版本未填写描述。';
        })
        .catch((err) => {
          if (node.isConnected) node.textContent = '读取描述失败：' + err.message;
        });
    });
    const report = $('[data-mw-report]', host);
    if (report)
      cachedFile(report.dataset.mwReport)
        .then((file) => {
          if (report.isConnected) report.innerHTML = validationBody(file, selectedAsset());
        })
        .catch((err) => {
          if (report.isConnected) report.textContent = '读取校验报告失败：' + err.message;
        });
    const materials = $('[data-mw-materials]', host);
    if (materials)
      materialBindings(materials.dataset.mwMaterials)
        .then((rows) => {
          if (materials.isConnected) materials.innerHTML = materialTable(rows);
        })
        .catch((err) => {
          if (materials.isConnected) materials.textContent = '读取材质槽失败：' + err.message;
        });
    for (const canvas of host.querySelectorAll('[data-mw-canvas]')) {
      const a = selectedAsset();
      views.push(sceneViewport(
        canvas,
        { modelPreview: true, objects: [{
          id: a.id, name: a.name, modelUrl: canvas.dataset.mwCanvas, x: 0, z: 0, rotation: 0,
        }] },
        (instanceId, hit) => calibration?.pick(hit),
      ));
      canvas.onpointerdown = () => {
        drag = true;
        lastViewInput = Date.now();
      };
      canvas.onwheel = () => {
        lastViewInput = Date.now();
      };
    }
  }
  function releaseDrag() {
    if (drag) lastViewInput = Date.now();
    drag = false;
  }
  function render() {
    rig?.destroy();
    rig = null;
    for (const view of views.splice(0)) view.destroy();
    host.innerHTML = content(live, s, services);
    showFiles();
  }
  function navigate(stage, assetId = '') {
    Object.assign(s, { stage, assetId, fileId: '', compare: false, filter: 'all' });
    setRoute(s, live);
    render();
  }
  async function commit(next, message) {
    if (dead) return;
    deferredRefresh = false;
    if (ownsDialog && dialog.open) closeDialog();
    ownsDialog = false;
    await refresh(next);
    if (message) notice(message);
  }
  async function submit(button, operation, message, form) {
    if (busy) return;
    busy = true;
    button.disabled = true;
    try {
      await commit(await operation(), message);
    } catch (err) {
      if (dead) return;
      if (err.status === 409) deferredRefresh = true;
      if (form?.isConnected && dialog.open) {
        errorBox(form, err.message);
        if (err.status === 409 && form.dataset.viewEdit) {
          button.hidden = true;
          $('[data-mw-cancel]', form).textContent = '返回并刷新';
        }
      } else notice(err.message, true);
      if ((!form || !dialog.open) && deferredRefresh) {
        deferredRefresh = false;
        await refresh();
      }
    } finally {
      busy = false;
      button.disabled = false;
    }
  }
  function showForm(title, body, label, save, message) {
    ownsDialog = true;
    showDialog(title, formBody(body, label));
    const form = $('.mw-dialog', dialog),
      button = $('[type=submit]', form);
    $('[data-mw-cancel]', form).onclick = closeDialog;
    form.onsubmit = (e) => {
      e.preventDefault();
      if (form.reportValidity()) submit(button, () => save(form), message, form);
    };
    return form;
  }
  function dialogClosed() {
    if (!ownsDialog) return;
    ownsDialog = false;
    if (deferredRefresh && !busy && !dead) {
      deferredRefresh = false;
      refresh().catch((err) => notice(err.message, true));
    }
  }
  function editBrief(a) {
    const f = current(live, a, 'brief');
    if (!f) return;
    const form = showForm(
      '修改美术描述',
      '<label>美术描述<textarea name="description" rows="8" required maxlength="3000"></textarea></label><p>采用后，从概念图开始按新描述重新制作。</p>',
      '采用描述并继续',
      (form) =>
        takeOver(selectedAsset(), 'adopt', {
          stage: 'brief',
          baseArtifactId: f.id,
          description: form.elements.description.value.trim(),
        }),
      '已采用美术描述',
    );
    const button = $('[type=submit]', form);
    button.disabled = true;
    cachedFile(f.url)
      .then((file) => {
        if (!form.isConnected) return;
        form.elements.description.value = file.description || '';
        button.disabled = false;
        form.elements.description.focus();
      })
      .catch((err) => {
        if (form.isConnected) errorBox(form, err.message);
      });
  }
  function editImage(a, restore = false) {
    const stage = 'concept';
    const f = current(live, a, stage);
    const previous = restore && files(live, a, stage).find(row => row.id === s.fileId);
    if (!f || (restore && !previous)) return;
    const title = restore ? '采用历史图' : '上传手改图';
    showForm(
      title,
      (restore
        ? img(previous.url, '选中的历史图', 'mw-dialog-preview')
        : '<label>手改图片<input type="file" name="image" accept="image/png,image/jpeg,image/webp" required></label>') +
        '<p>' +
        html(a.name + ' · 概念图') +
        '。采用后保存为新版本，后续任务从这里继续。</p>',
      '采用图片并继续',
      async (form) => {
        let image;
        if (restore) {
          const response = await fetch(url(previous.url));
          if (!response.ok) throw new Error('无法读取历史图。');
          image = await readFile(await response.blob());
        } else {
          const file = form.elements.image.files[0];
          if (file.size > 10 * 1024 * 1024) throw new Error('单张手改图最大为 10 MB。');
          image = await readFile(file);
        }
        const next = await takeOver(selectedAsset(), 'adopt', {
          stage,
          baseArtifactId: f.id,
          image,
        });
        Object.assign(s, { fileId: '', compare: false });
        return next;
      },
      '已采用新图片',
    );
  }
  function editDraftConcept(a, op) {
    if (s.stage !== 'concept' || !editableDraftConcept(live, a)) return;
    const assetKey = a.id, baseFile = current(live, a, 'concept');
    const history = files(live, a, 'concept');
    const selected = history.find(file => file.id === s.fileId) || baseFile;
    const version = file => file.version ?? history.indexOf(file) + 1;
    const restoring = op === 'restore', uploading = op === 'upload';
    if (restoring && selected.id === baseFile.id) return;
    if (!restoring && selected.id !== baseFile.id) return;
    const title = restoring ? '恢复为新版本' : uploading ? '上传手改图' : '提出修改';
    const submitLabel = op === 'feedback' ? '保存修改意见' : '保存为新版本';
    const instructions = restoring
      ? '将 v' + version(selected) + ' 的图片另存为最新版本，保留现有历史。'
      : uploading ? '手改图将另存为新版本，保留当前原图。' : '意见将记录在这版概念图下，保存后等待处理。';
    let lastSubmission;
    showForm(
      title,
      '<p>' + html(a.name) + ' · 当前概念图 v' + html(version(baseFile)) + '。' + html(instructions) + '</p>' +
        (uploading ? '<label>手改图片（PNG、JPEG 或 WebP，最大 10 MB）<input type="file" name="image" accept="image/png,image/jpeg,image/webp" required></label>' : '') +
        (restoring ? img(selected.url, '即将恢复的历史图', 'mw-dialog-preview') : '') +
        '<label>' + (op === 'feedback' ? '修改意见' : '本次修改说明（选填）') +
        '<textarea name="feedback" rows="4" maxlength="3000"' + (op === 'feedback' ? ' required' : '') + '></textarea></label>',
      submitLabel,
      async form => {
        const feedback = form.elements.feedback.value.trim();
        if (op === 'feedback' && !feedback) throw new Error('请填写修改意见。');
        const file = form.elements.image?.files[0];
        if (uploading && (!file || file.size > 10 * 1024 * 1024))
          throw new Error('请选择 10 MB 以内的手改图。');
        if (!lastSubmission || lastSubmission.file !== file || lastSubmission.feedback !== feedback)
          lastSubmission = { file, feedback, requestId: crypto.randomUUID() };
        const input = { assetKey, action: op, baseArtifactId: baseFile.id, requestId: lastSubmission.requestId, feedback };
        if (uploading) input.image = await readFile(file);
        if (restoring) input.fromArtifactId = selected.id;
        try {
          const next = await post('concept-proposal', input);
          if (!dead && s.assetId === assetKey) Object.assign(s, { fileId: '', compare: false });
          return next;
        } catch (err) {
          if (err.status === 409 && form.isConnected) {
            $('[type=submit]', form).hidden = true;
            $('[data-mw-cancel]', form).textContent = '查看最新版本';
          }
          throw err;
        }
      },
      op === 'feedback' ? '修改意见已保存，待处理。' : '已保存新的概念图版本。',
    );
  }
  function requestRevision(a, fixedStage) {
    const review = !fixedStage && a.modelCandidate?.status === 'pending' && !a.productionPaused;
    const options = [
      ['', '由 Agent 判断'],
      ['concept', '2D 概念图'],
      ['model', '3D 模型'],
    ];
    const scope = fixedStage
      ? '<p>从' + stages[fixedStage] + '开始重新制作，下游产物将随之更新。</p>'
      : '<label>返工起点<select name="fromStage">' +
        options.map(([key, label]) => '<option value="' + key + '">' + label + '</option>').join('') +
        '</select></label>';
    showForm(
      fixedStage ? '反馈并重新生成' : '模型返工意见',
      scope +
        '<label>修改意见<textarea name="feedback" rows="4" maxlength="3000" required placeholder="说明具体的部件、颜色或形状，以及预期的效果"></textarea></label>',
      '提交返工',
      async (form) => {
        const feedback = form.elements.feedback.value.trim(),
          fromStage = fixedStage || form.elements.fromStage?.value;
        if (!feedback) throw new Error('请填写修改意见。');
        const details = { feedback, ...(fromStage ? { fromStage } : {}) };
        const next = review
          ? await post('model-review', {
              assetKey: a.id,
              version: a.modelCandidate.version,
              decision: 'revise',
              ...details,
            })
          : await takeOver(selectedAsset(), 'revise', details);
        Object.assign(s, { fileId: '', compare: false });
        return next;
      },
      '已提交返工意见',
    );
  }
  function handModel(a) {
    const failed = canReplace(live, a);
    const candidate = a.modelCandidate;
    const pending =
      candidate?.status === 'pending' && !a.productionPaused && task(live, a, 'review')?.status === 'blocked';
    const baseFile = current(live, a, 'model');
    if (!failed && !pending && !baseFile) return notice('当前没有可替换的模型。', true);
    const form = showForm(
      '上传并采用手改 GLB',
      '<p>' +
        html(a.name) +
        ' · 需要的模型节点：' +
        html(partSummary(a)) +
        '。模型通过结构校验后，将作为美术采用版本交给地编。</p>' +
        '<label>模型来源<select name="source"><option value="file">上传本地 GLB</option><option value="catalog">选择已上传的目录版本</option></select></label>' +
        '<label data-file-row>模型文件（最大 32 MB）<input type="file" name="file" accept=".glb,model/gltf-binary" required></label>' +
        '<label data-catalog-row hidden>已上传的目录版本<select name="catalog"></select></label>',
      '校验并采用',
      async (form) => {
        let model;
        if (form.elements.source.value === 'catalog') {
          model = uploads[Number(form.elements.catalog.value)];
          if (!model || form.elements.catalog.value === '') throw new Error('请先选择目录中的人工模型。');
        } else {
          const file = form.elements.file.files[0];
          if (!file || file.size > 32 * 1024 * 1024) throw new Error('请选择 32 MB 以内的 GLB 文件。');
          model = await api('/api/library', 'POST', {
            name: a.name,
            kind: a.kind,
            parts: partsOf(a),
            styleVersion: live.styleVersion,
            file: await readFile(file),
          });
        }
        if (failed) return post('replacement', { assetKey: a.id, assetId: model.id, version: model.version });
        const details = { assetId: model.id, assetVersion: model.version };
        if (pending)
          return post('model-review', {
            assetKey: a.id,
            version: candidate.version,
            decision: 'adopt',
            ...details,
          });
        return takeOver(selectedAsset(), 'adopt', {
          stage: 'model',
          baseArtifactId: baseFile.id,
          ...details,
        });
      },
      '已校验并采用手改模型',
    );
    let uploads = [];
    const fields = form.elements,
      catalogRow = $('[data-catalog-row]', form),
      fileRow = $('[data-file-row]', form);
    fields.source.onchange = async () => {
      const catalog = fields.source.value === 'catalog';
      fileRow.hidden = catalog;
      catalogRow.hidden = !catalog;
      fields.file.required = !catalog;
      fields.catalog.required = catalog;
      if (!catalog || uploads.length) return;
      fields.catalog.innerHTML = '<option value="">正在读取目录…</option>';
      try {
        const result = await api('/api/library?q=');
        if (!form.isConnected) return;
        uploads = (result.assets || []).filter((row) => row.source === 'upload');
        fields.catalog.innerHTML =
          '<option value="">' +
          (uploads.length ? '选择模型' : '暂无已上传的模型') +
          '</option>' +
          uploads
            .map(
              (row, i) => '<option value="' + i + '">' + html(row.name + ' · v' + row.version) + '</option>',
            )
            .join('');
      } catch (err) {
        if (form.isConnected) errorBox(form, err.message);
      }
    };
  }
  function click(e) {
    const button = e.target.closest('button');
    if (!button || !host.contains(button) || button.disabled || busy) return;
    const d = button.dataset,
      a = selectedAsset();
    if (d.mwStage) return navigate(d.mwStage, s.assetId);
    if (d.mwOpen) return navigate(d.mwTo || s.stage, d.mwOpen);
    if ('mwBack' in d) return navigate(s.stage);
    if (d.mwFilter) {
      s.filter = d.mwFilter;
      return render();
    }
    if (d.mwFile) {
      s.fileId = d.mwFile;
      return render();
    }
    if (d.mwToggleAsset) {
      const row = assets(live).find((asset) => asset.id === d.mwToggleAsset);
      if (row)
        return submit(
          button,
          () => control(row, row.productionPaused ? 'resume' : 'pause'),
          row.productionPaused ? '已继续制作' : '已暂停此资产',
        );
      return;
    }
    if (!a) return;
    if (d.cvAction) {
      return handleViewAction(button, live, a, current(live, a, 'concept'), services, {
        post, submit, showForm(...args) {
          const form = showForm(...args);
          form.dataset.viewEdit = 'true';
          return form;
        },
      });
    }
    if ('mwMatch' in d) {
      const c = a.match?.candidates?.[Number(d.mwMatch)];
      if (c)
        submit(
          button,
          () => post('matches', { assetKey: a.id, assetId: c.id, version: c.version }),
          '已采用目录模型',
        );
      return;
    }
    switch (d.mwAction) {
      case 'new':
        return submit(button, () => post('matches', { assetKey: a.id, newModel: true }), '已分派新做任务');
      case 'pause':
      case 'resume':
        return submit(
          button,
          () => control(a, d.mwAction),
          d.mwAction === 'pause' ? '已暂停此资产' : '已继续制作',
        );
      case 'compare':
        s.compare = !s.compare;
        return render();
      case 'edit-brief':
        return editBrief(a);
      case 'edit-image':
      case 'restore-image':
        return editImage(a, d.mwAction === 'restore-image');
      case 'proposal-feedback':
      case 'proposal-upload':
      case 'proposal-restore':
        return editDraftConcept(a, d.mwAction.slice('proposal-'.length));
      case 'regenerate':
        return requestRevision(a, s.stage);
      case 'revision':
        return requestRevision(a);
      case 'upload-model':
        return handModel(a);
      case 'approve':
        return submit(
          button,
          () =>
            post('model-review', { assetKey: a.id, version: a.modelCandidate.version, decision: 'approve' }),
          '已采用候选模型',
        );
      case 'retry':
        return submit(button, () => post('retry', { taskKey: task(live, a, s.stage).key }), '任务已重新排队');
    }
  }
  function change(e) {
    if (e.target.matches('[data-mw-asset]')) navigate(s.stage, e.target.value);
  }
  function snapshot() {
    return { ...s };
  }
  host.addEventListener('click', click);
  host.addEventListener('change', change);
  window.addEventListener('pointerup', releaseDrag);
  window.addEventListener('pointercancel', releaseDrag);
  dialog.addEventListener('close', dialogClosed);
  showFiles();
  return {
    snapshot,
    updateModelCapabilities() {
      if (!dead && !busy && !ownsDialog && s.stage === 'concept' && s.assetId) render();
    },
    dirty: () =>
      busy || rig?.dirty() || calibration?.dirty() || (ownsDialog && dialog.open) || drag || (lastViewInput && Date.now() - lastViewInput < 1800),
    destroy() {
      dead = true;
      rig?.destroy();
      for (const view of views.splice(0)) view.destroy();
      host.removeEventListener('click', click);
      host.removeEventListener('change', change);
      window.removeEventListener('pointerup', releaseDrag);
      window.removeEventListener('pointercancel', releaseDrag);
      dialog.removeEventListener('close', dialogClosed);
    },
  };
}
