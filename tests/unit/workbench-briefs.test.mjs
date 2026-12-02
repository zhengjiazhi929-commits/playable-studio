import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelHTML } from '../../apps/web/pages/models.js';

test('a saved brief can be read before its model source or production is confirmed', () => {
  const asset = { id: 'actor', name: '主角', parts: ['body'], match: { status: 'review', reason: '等待核对角色绑定。' } };
  const brief = { kind: 'brief', assetKey: asset.id, url: '/files/brief' };
  const project = {
    id: 'brief-review', status: 'draft', spec: { assets: [asset] },
    tasks: [{ key: 'brief:actor', status: 'done' }], artifacts: [brief],
  };
  const render = (stage, assetId = '') => modelHTML(project, { stage, assetId });
  const list = render('brief');
  assert.match(list, /1 \/ 1 已完成/);
  assert.match(list, /描述已完成/);
  assert.match(list, /来源待核/);
  assert.match(list, /查看描述/);
  const detail = render('brief', asset.id);
  assert.match(detail, /data-mw-brief=/);
  assert.match(detail, /href="#\/p\/brief-review\/assets"/);
  assert.doesNotMatch(detail, /data-mw-action="(?:edit-brief|pause|resume|retry|new)"/);
  assert.match(render('concept', asset.id), /等待核对角色绑定/);
  assert.doesNotMatch(render('concept'), /class="mw-gallery-card"/);

  brief.superseded = true;
  assert.doesNotMatch(render('brief'), /查看描述/);
  assert.match(render('brief', asset.id), /确认资产匹配/);
  brief.superseded = false;
  asset.match.status = 'new';
  assert.doesNotMatch(render('brief', asset.id), /data-mw-action="(?:edit-brief|pause|resume)"/);
  assert.match(render('brief', asset.id), /data-mw-stage="concept"/);
  project.status = 'running';
  project.tasks.push({ key: 'concept:actor', status: 'queued' });
  assert.doesNotMatch(render('brief', asset.id), /data-mw-action="edit-brief"/);
  for (const key of ['model:actor', 'import:actor', 'review:actor', 'place:actor', 'check'])
    project.tasks.push({ key, status: 'queued' });
  assert.match(render('brief', asset.id), /data-mw-action="edit-brief"/);
});

test('a concept proposal shows its scheduling and file separately from source review', () => {
  const asset = { id: 'actor', name: '主角', parts: ['body'], match: { status: 'review' } };
  const project = {
    id: 'concept-proposal', status: 'draft', spec: { assets: [asset] }, tasks: [], artifacts: [],
  };
  const render = (stage, assetId = '') => modelHTML(project, { stage, assetId });
  assert.doesNotMatch(render('concept'), /class="mw-gallery-card"/);
  project.tasks.push({ key: 'concept:actor', scope: 'visual-proposal-only', status: 'queued' });
  assert.match(render('concept'), /class="mw-gallery-card"/);
  assert.match(render('concept', asset.id), /已安排/);
  assert.match(render('concept', asset.id), /还没有可查看的概念图/);
  project.artifacts.push({ id: 'concept-v1', kind: 'concept', assetKey: asset.id, url: '/files/image', reviewStatus: 'pending' });
  project.tasks[0].status = 'done';
  assert.match(render('concept'), /已有图 1/);
  const detail = render('concept', asset.id);
  assert.match(detail, /来源待核/);
  assert.match(detail, /待美术确认/);
  assert.match(detail, /href="#\/p\/concept-proposal\/assets"/);
  assert.doesNotMatch(detail, /data-mw-action="(?:edit-image|regenerate|retry|pause|resume|restore-image|new)"/);
  assert.doesNotMatch(detail, /data-mw-action="proposal-/);
  project.artifacts.push({ id: 'brief-v1', kind: 'brief', assetKey: asset.id, url: '/files/brief' });
  assert.match(render('concept'), /查看 \/ 改稿/);
  assert.match(render('concept', asset.id), /data-mw-action="proposal-feedback"/);
  assert.match(render('concept', asset.id), /data-mw-action="proposal-upload"/);
  assert.doesNotMatch(render('concept', asset.id), /data-mw-action="proposal-restore"/);
  project.artifacts.push({ id: 'concept-v2', version: 2, kind: 'concept', assetKey: asset.id, url: '/files/upload' });
  project.conceptProposalFeedback = [
    { assetKey: asset.id, baseArtifactId: 'concept-v1', baseVersion: 1, feedback: '调亮主色', status: 'pending' },
    { assetKey: 'another', baseVersion: 1, feedback: '其他资产的意见', status: 'pending' },
  ];
  const history = modelHTML(project, { stage: 'concept', assetId: asset.id, fileId: 'concept-v1' });
  assert.match(history, /data-mw-action="proposal-restore"/);
  assert.match(history, /data-mw-action="compare"/);
  assert.match(history, /针对概念图 v1/);
  assert.match(history, /调亮主色/);
  assert.doesNotMatch(history, /其他资产的意见|data-mw-action="proposal-(?:upload|feedback)"/);
  project.status = 'running';
  assert.doesNotMatch(render('concept', asset.id), /data-mw-action="proposal-/);
  assert.match(render('model', asset.id), /确认资产匹配/);
});

test('the GLB input strip keeps the recorded main and side versions after the concept changes', () => {
  const origin = globalThis.location;
  globalThis.location = new URL('http://localhost');
  try {
    const asset = { id: 'counter', name: '柜台', kind: 'prop', match: { status: 'new' },
      conceptViews: { baseArtifactId: 'new-main', status: 'editing', revision: 2, selected: [] } };
    const project = {
      id: 'frozen-inputs', status: 'running', spec: { assets: [asset] }, tasks: [],
      artifacts: [
        { kind: 'concept', id: 'old-main', url: '/files/main1', superseded: true },
        { kind: 'concept-view', id: 'old-side', url: '/files/side1', view: 'left', baseArtifactId: 'old-main', version: 1 },
        { kind: 'concept', id: 'new-main', url: '/files/main2' },
        { kind: 'model', id: 'model', url: '/files/test.glb',
          inputViews: [{ artifactId: 'old-main', view: 'front' }, { artifactId: 'old-side', view: 'left' }] },
      ].map(file => ({ ...file, assetKey: asset.id })),
    };
    const rendered = modelHTML(project, { stage: 'model', assetId: asset.id });
    assert.match(rendered, /src="http:\/\/localhost\/files\/main1"/);
    assert.match(rendered, /src="http:\/\/localhost\/files\/side1"/);
    assert.match(rendered, /<figcaption>主图 · 正面<\/figcaption>/);
    assert.match(rendered, /<figcaption>左侧<\/figcaption>/);
    assert.doesNotMatch(rendered, /files\/main2/);
  } finally {
    if (origin === undefined) delete globalThis.location;
    else globalThis.location = origin;
  }
});
