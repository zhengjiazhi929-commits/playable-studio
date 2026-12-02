import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { unzipSync } from 'fflate';
import { createStudio } from '../../apps/api/server.mjs';
import { addArtifact } from '../../core/task-state.mjs';

const directory = await mkdtemp(join(tmpdir(), 'game-production-browser-'));
const studio = createStudio({ directory, env: { STUDIO_MODEL_SETTINGS_KEY_FILE: join(directory, 'test-settings.key') } });
const stages = ['planning', 'brief', 'concept', 'model', 'scene'];
const stageModel = stage => stage === 'planning' ? 'studio/GPT-planning-demo' : stage + '-demo';
const gpModels = [stageModel('planning'), 'gpt-image-demo'];
let catalogIds = [...stages.map(stageModel), gpModels[1]];
let catalogRequests = 0;
let holdCatalog = false;
function holdNextCatalog() {
  holdCatalog = true;
  return once(providerServer, 'held-catalog', { signal: AbortSignal.timeout(10_000) }).then(([send]) => send);
}
const providerServer = createServer((req, res) => {
  if (req.url !== '/v1/models' || req.method !== 'GET' || req.headers.authorization !== 'Bearer browser-test-only') {
    res.writeHead(404).end();
    return;
  }
  catalogRequests++;
  const send = (status = 200) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? { data: catalogIds.map(id => ({ id })) } : {}));
  };
  if (holdCatalog) {
    holdCatalog = false;
    providerServer.emit('held-catalog', send);
  } else send();
});
let browser;

try {
  await new Promise((resolve, reject) => studio.server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + studio.server.address().port;
  await new Promise((resolve, reject) => providerServer.once('error', reject).listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 810 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(45_000);
  await page.goto(origin);
  assert.equal(await page.title(), '游戏制作平台 · Playable Studio');
  const captures = process.env.STUDIO_SCREENSHOTS;
  async function capture(name) {
    if (!captures) return;
    await mkdir(captures, { recursive: true });
    await page.screenshot({ path: join(captures, name + '.png') });
  }
  await page.getByRole('heading', { name: '游戏制作工作台', exact: true }).waitFor();
  await capture('home');
  async function openModelSettings() {
    await page.getByRole('button', { name: '服务连接', exact: true }).click();
    await page.getByRole('button', { name: '模型设置', exact: true }).click();
    await page.getByRole('heading', { name: '供应商服务' }).waitFor();
  }
  const row = stage => page.locator('[data-stage="' + stage + '"]');
  const service = stage => row(stage).locator('select[name="provider"]');
  const picker = stage => row(stage).locator('select[name="modelChoice"]');
  const search = stage => row(stage).getByRole('combobox', { name: /的可用模型$/ });
  const results = stage => row(stage).getByRole('listbox').getByRole('option');
  async function chooseModel(stage, id) {
    await search(stage).fill(id);
    await row(stage).getByRole('listbox').getByRole('option', { name: id, exact: true }).click();
    assert.equal(await search(stage).inputValue(), id);
    assert.equal(await picker(stage).inputValue(), id);
  }
  const storedSettings = async () => (await page.request.get(origin + '/api/model-settings')).json();
  async function saveSettings() {
    const saved = page.waitForResponse(r => r.url() === origin + '/api/model-settings' && r.request().method() === 'PUT');
    await page.getByRole('button', { name: '保存模型设置' }).click();
    const response = await saved;
    assert.equal(response.status(), 200);
    return response.json();
  }
  async function assertStagePickers() {
    assert.equal(await row('segment').count(), 0);
    for (const stage of stages) {
      await search(stage).waitFor({ state: 'visible' });
      assert.equal(await picker(stage).isHidden(), true);
    }
  }
  async function assertSharedCatalog(expectedRequests) {
    for (const stage of stages) {
      // Saved bindings appear before the catalog responds. Wait for every advertised option.
      for (const model of catalogIds)
        await picker(stage).locator('option[value="' + model + '"]').waitFor({ state: 'attached' });
    }
    assert.equal(catalogRequests, expectedRequests, '全部环节应共享本次打开设置时的一个目录请求');
  }

  await openModelSettings();
  await assertStagePickers();
  await page.getByRole('button', { name: '添加服务' }).click();
  await page.getByLabel('服务名称').fill('浏览器测试网关');
  await page.getByLabel('API 根地址').fill('http://127.0.0.1:' + providerServer.address().port + '/v1');
  await page.getByLabel('API Key').fill('browser-test-only');
  await page.getByLabel('并发上限').fill('3');
  assert.equal(catalogRequests, 0);
  const added = await saveSettings();
  const providerId = added.providers[0].id;
  assert.ok(stages.every(stage => added.stages[stage] === null));
  // First save persists the key and loads the model options in this same dialog.
  await assertStagePickers();
  await assertSharedCatalog(1);
  assert.equal(await page.getByLabel('API Key').inputValue(), '');
  assert.equal(await page.getByLabel('并发上限').inputValue(), '3');
  for (const stage of stages) {
    assert.equal(await service(stage).inputValue(), '');
    assert.equal(await picker(stage).inputValue(), '');
    await search(stage).fill('gp');
    assert.deepEqual(await results(stage).allTextContents(), gpModels);
    await search(stage).fill('');
    assert.deepEqual(await results(stage).allTextContents(), catalogIds);
    await search(stage).press('Escape');
    assert.equal(await search(stage).getAttribute('aria-expanded'), 'false');
  }
  assert.equal(catalogRequests, 1, '逐字搜索应复用已加载的目录');
  await service('brief').selectOption(providerId);
  await search('brief').fill('not-an-advertised-model');
  await row('brief').getByText('没有匹配的模型', { exact: true }).waitFor();
  assert.deepEqual(await results('brief').allTextContents(), []);
  await search('brief').press('Enter');
  assert.equal(await picker('brief').inputValue(), '');
  await page.getByRole('button', { name: '保存模型设置' }).click();
  assert.equal(await search('brief').evaluate(input => input.validity.valid), false);
  assert.equal((await storedSettings()).revision, added.revision);
  await service('brief').selectOption('');
  await search('planning').fill('GP');
  await search('planning').press('ArrowDown');
  await search('planning').press('Enter');
  assert.equal(await search('planning').inputValue(), stageModel('planning'));
  assert.equal(await service('planning').inputValue(), providerId);
  const firstSelection = await saveSettings();
  assert.deepEqual(firstSelection.stages.planning, { providerId, model: stageModel('planning') });
  assert.ok(stages.slice(1).every(stage => firstSelection.stages[stage] === null));
  await page.locator('#viewer').waitFor({ state:'hidden' });

  const storedCatalog = (await storedSettings()).cachedCatalogs[providerId];
  assert.deepEqual(storedCatalog.models, catalogIds);
  assert.ok(Number.isFinite(Date.parse(storedCatalog.fetchedAt)));
  const catalogUrl = origin + '/api/model-settings/providers/' + providerId + '/models';
  const options = stage => picker(stage).locator('option').evaluateAll(items => items.map(item => item.value));
  async function assertImmediateCachedChoices() {
    // A synchronous DOM read while the supplier is blocked catches waiting for the remote response.
    for (const stage of stages)
      assert.deepEqual(await options(stage), ['', ...storedCatalog.models], stage + ' 应立即显示已保存的目录');
  }

  // Opening the first dialog after a full page reload must use the local directory.
  await page.reload();
  const firstLookup = holdNextCatalog();
  await openModelSettings();
  const firstReply = await firstLookup;
  await assertStagePickers();
  await assertImmediateCachedChoices();
  for (const stage of stages.slice(1)) {
    assert.equal(await service(stage).inputValue(), '');
    await chooseModel(stage, stageModel(stage));
    assert.equal(await service(stage).inputValue(), providerId);
  }
  const maxImages = row('model').locator('[name=maxInputImages]');
  assert.equal(await maxImages.inputValue(), '1');
  await maxImages.fill('3');
  await chooseModel('model', 'brief-demo');
  assert.equal(await maxImages.inputValue(), '1', '切换型号后应显示新型号自己的上限');
  await chooseModel('model', stageModel('model'));
  assert.equal(await maxImages.inputValue(), '3', '切回型号应保留本次设置');
  firstReply(503);
  const retry = row('brief').locator('[data-retry-models]');
  await retry.waitFor({ state: 'visible' });
  await assertImmediateCachedChoices();

  // Explicit retry preserves the editable selection and allows saving while the remote is still pending.
  const retriedLookup = holdNextCatalog();
  await retry.click();
  const retriedReply = await retriedLookup;
  await assertImmediateCachedChoices();
  await chooseModel('scene', 'brief-demo');
  await chooseModel('scene', 'scene-demo');
  await search('scene').fill('gp');
  await search('scene').press('Escape');
  assert.equal(await search('scene').inputValue(), stageModel('scene'), '取消检索应恢复已选择的型号');
  assert.equal(catalogRequests, 3, '各环节共用一次显式重试');
  const allSelections = await saveSettings();
  await page.locator('#viewer').waitFor({ state: 'hidden' });
  for (const stage of stages)
    assert.deepEqual(allSelections.stages[stage], {
      providerId, model: stageModel(stage), ...(stage === 'model' && { maxInputImages: 3 }),
    });
  // A supplier can retire an existing binding while refreshing.
  catalogIds = catalogIds.filter(id => id !== stageModel('planning'));
  const refreshed = page.waitForResponse(catalogUrl);
  retriedReply();
  await refreshed;

  const revokedLookup = holdNextCatalog();
  await openModelSettings();
  const revokedReply = await revokedLookup;
  assert.equal(await maxImages.inputValue(), '3');
  for (const stage of stages) {
    assert.equal(await service(stage).inputValue(), providerId);
    assert.equal(await search(stage).inputValue(), stageModel(stage));
    assert.ok((await options(stage)).includes('brief-demo'), '重新打开可以立即选择缓存型号');
  }
  assert.ok(!(await options('scene')).includes(stageModel('planning')), '已下架型号只在其原有绑定中保留');
  await chooseModel('planning', 'concept-demo');
  revokedReply(403);
  await row('planning').getByText(/拒绝读取/).waitFor();
  for (const stage of stages) {
    assert.deepEqual(await options(stage), ['', stageModel(stage)], '拒绝访问后该行仅保留原绑定');
    await service(stage).selectOption('');
    assert.equal(await picker(stage).inputValue(), '', '清空服务后应移除当前环节的显式型号');
  }
  const inherited = await saveSettings();
  await page.locator('#viewer').waitFor({ state: 'hidden' });
  assert.equal(inherited.providers.length, 1);
  assert.ok(stages.every(stage => inherited.stages[stage] === null));
  assert.equal((await storedSettings()).cachedCatalogs[providerId], undefined);

  const uncachedLookup = holdNextCatalog();
  await openModelSettings();
  const uncachedReply = await uncachedLookup;
  for (const stage of stages) assert.deepEqual(await options(stage), ['']);
  uncachedReply();
  await assertSharedCatalog(5);
  await page.locator('#viewer').getByRole('button', {name: '关闭', exact: true}).click();
  const nextRefresh = holdNextCatalog();
  await openModelSettings();
  const finishRefresh = await nextRefresh;
  await search('concept').fill('gp');
  assert.deepEqual(await results('concept').allTextContents(), [gpModels[1]]);
  catalogIds.push('catalog/GpT-latest');
  finishRefresh();
  await row('concept').getByRole('option', { name: 'catalog/GpT-latest', exact: true }).waitFor();
  assert.equal(await search('concept').inputValue(), 'gp');
  assert.deepEqual(await results('concept').allTextContents(), [gpModels[1], 'catalog/GpT-latest']);
  await search('concept').press('Tab');
  assert.equal(await search('concept').inputValue(), '');
  await page.getByRole('button', { name: '移除服务' }).click();
  await saveSettings();
  await page.locator('#viewer').waitFor({ state:'hidden' });
  const modelSettings = await storedSettings();
  assert.equal(modelSettings.providers.length, 0);
  assert.ok(stages.every(stage => modelSettings.stages[stage] === null));
  await page.getByRole('button', { name: '填入示例需求' }).click();
  await page.getByRole('button', { name: '生成项目规格' }).click();
  await page.getByRole('heading', { name: '项目规格', exact: true }).waitFor();
  const projectId = page.url().split('/p/')[1].split('/')[0];
  const projectUrl = origin + '/api/projects/' + projectId;
  const saved = async () => (await page.request.get(projectUrl)).json();
  let current = await saved();
  assert.equal(current.status, 'draft');
  assert.ok(current.plannedAt && !current.scene);
  assert.ok(!current.tasks.some((t) => ['art', 'scene'].includes(t.role) && t.status === 'running'));
  await capture('overview');
  const message = page.locator('#pc-text');
  await message.fill('补充验收标准：镜头能看清炉门。');
  for (const name of ['玩法规则', '资产清单', '场景要求', '验收标准']) {
    await page.locator('#project-nav').getByRole('link', { name, exact: true }).click();
    await page.getByRole('heading', { name, exact: true }).waitFor();
    assert.equal(await message.inputValue(), '补充验收标准：镜头能看清炉门。');
  }
  await page.getByRole('button', { name: '发送项目消息' }).click();
  await page.waitForFunction(() => document.querySelector('#pc-text')?.value === '');
  assert.ok((await saved()).spec.acceptance.some((v) => v.includes('镜头能看清炉门')));
  await page.getByRole('button', { name: '编辑规格' }).click();
  await page.locator('[data-spec-add]').click();
  await page.locator('[data-field="line"]').last().fill('烤箱门的开合状态可辨认。');
  await page.getByRole('button', { name: '开始制作', exact: true }).click();
  assert.equal((await saved()).status, 'draft');
  await page.getByRole('button', { name: '保存规格' }).click();
  await page.getByText('烤箱门的开合状态可辨认。', { exact: true }).first().waitFor();
  await page.getByRole('button', { name: '开始制作', exact: true }).click();
  await page
    .locator('#project-nav')
    .getByRole('link', { name: /3D 模型制作/ })
    .click();
  await page.locator('#project-nav').getByRole('link', { name: '2D 概念图', exact: true }).click();
  if (captures) {
    const gallery = page.locator('.mw-gallery-image img');
    await gallery.first().waitFor();
    await gallery.evaluateAll((images) => Promise.all(images.map((im) => im.decode())));
  }
  await capture('models');
  let sentRevision = false;
  // Inspect readiness through the public API, and exercise every human decision in the UI.
  for (let i = 0; i < 150; i++) {
    current = await saved();
    if (current.status === 'review') break;
    const match = current.spec.assets.find((a) => a.match?.status === 'review');
    const candidate = current.spec.assets.find((a) => a.modelCandidate?.status === 'pending');
    if (match) {
      await page.locator('#project-nav').getByRole('link', { name: '项目规格', exact: true }).click();
      await page.locator('#project-nav').getByRole('link', { name: '资产清单', exact: true }).click();
      await page.locator('[data-spec-new]').first().click();
    } else if (candidate) {
      if (!sentRevision) {
        // Submit a model change while looking at the scene, through the same project chat.
        await page.locator('#project-nav').getByRole('link', { name: /^地编/ }).click();
        await page.getByLabel('消息对象').selectOption('model');
        await page
          .getByLabel('返修模型')
          .selectOption(JSON.stringify([candidate.id, candidate.modelCandidate.version]));
        await page.getByLabel('返修起点').selectOption('model');
        await message.fill('调整模型造型，让主体边缘更加圆润。');
        await page.getByRole('button', { name: '发送项目消息' }).click();
        await page.waitForFunction(
          async ({ endpoint, asset, version }) => {
            const p = await (await fetch(endpoint)).json();
            const c = p.spec.assets.find((a) => a.id === asset)?.modelCandidate;
            return c && (c.version !== version || c.status === 'revision_requested');
          },
          { endpoint: projectUrl, asset: candidate.id, version: candidate.modelCandidate.version },
        );
        sentRevision = true;
        continue;
      }
      const reviewPath = '#/p/' + projectId + '/models/review/' + encodeURIComponent(candidate.id);
      await page.goto(origin + '/' + reviewPath);
      await page.getByRole('button', { name: '采用模型', exact: true }).click();
      await page.waitForFunction(
        async ({ endpoint, asset }) => {
          const data = await (await fetch(endpoint)).json();
          return data.spec.assets.find((a) => a.id === asset)?.modelCandidate?.status !== 'pending';
        },
        { endpoint: projectUrl, asset: candidate.id },
      );
    } else {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.ok(sentRevision, '项目对话应支持跨页提交模型返修');
  assert.equal((await saved()).status, 'review');
  await page.locator('#project-nav').getByRole('link', { name: /^地编/ }).click();
  await page.getByRole('heading', { name: '场景工作台' }).waitFor();
  await page.getByText('三维预览 · 拖动旋转 / 滚轮缩放').waitFor();
  await capture('scene');
  const object = page.getByLabel('场景物件');
  const ovenId = await object
    .locator('option')
    .evaluateAll((options) => options.find((o) => o.textContent.includes('烤箱'))?.value);
  assert.ok(ovenId, '烤箱应已进入地编场景');
  await object.selectOption(ovenId);
  await page.getByLabel('X 位置').fill('4');
  await page.getByLabel('Z 位置').fill('2');
  await page.getByLabel('旋转（度）').fill('57');
  await page.getByRole('button', { name: '保存位置' }).click();
  await page.getByText('已保存场景新版本').waitFor();
  await page.getByText('三维预览 · 拖动旋转 / 滚轮缩放').waitFor();
  await page.getByRole('button', { name: '确认美术', exact: true }).click();
  await page.getByRole('dialog').getByRole('img').waitFor();
  await page.getByRole('button', { name: '提交截图并确认' }).click();

  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('link', { name: '下载美术包', exact: true }).click();
  const download = await downloadPromise;
  const zip = unzipSync(new Uint8Array(await readFile(await download.path())));
  assert.ok(
    Object.keys(zip).some((key) => key.endsWith('.glb')),
    '交付包应包含正式 3D 模型',
  );
  const [{ id }] = (await (await page.request.get(origin + '/api/projects')).json()).projects;
  const project = await (await page.request.get(origin + '/api/projects/' + id)).json();
  const edited = project.scene.objects.find((o) => o.id === ovenId);
  assert.equal(project.status, 'complete');
  assert.equal(edited.rotation, 57);
  assert.equal(project.witness.version, project.scene.version);
  assert.equal(project.witness.source, 'webgl');
  assert.deepEqual(errors, []);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '对话', exact: true }).click();
  await message.waitFor({ state: 'visible' });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await capture('mobile-chat');
  await page.setViewportSize({ width: 1440, height: 810 });
  const sceneProject = studio.harness.create({ title: '场景拆解验证', brief: '餐厅场景里摆放柜台。' });
  const fixturePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQI12P4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
  studio.repo.change(sceneProject.id, draft => {
    draft.spec.revision = 1;
    draft.spec.assets = [
      { id: 'restaurant', kind: 'environment', name: '餐厅场景' },
      { id: 'counter', kind: 'prop', name: '柜台', match: { status: 'new' } },
      { id: 'machine', kind: 'prop', name: '汉堡机' },
    ];
    const concept = studio.repo.saveFile(fixturePng, 'image/png');
    const brief = studio.repo.saveFile(Buffer.from(JSON.stringify({ description: '保留侧面的取餐托盘' })), 'application/json');
    addArtifact(draft, { key: 'brief:counter', assetKey: 'counter' }, 'brief', brief, '柜台美术描述');
    for (const { id } of draft.spec.assets.filter(a => a.id !== 'machine'))
      addArtifact(draft, { key: 'concept:' + id, assetKey: id }, 'concept', concept, '完整概念图');
  });
  const sceneProjectUrl = origin + '/#/p/' + sceneProject.id;
  await page.goto(sceneProjectUrl + '/layout');
  const scenePanel = page.locator('[data-scene-breakdown="restaurant"]');
  await scenePanel.getByRole('button', { name: '上传或修改方案' }).click();
  assert.equal(await page.locator('[data-scene-breakdown="counter"]').count(), 0);
  const proposal = page.locator('[data-breakdown-form]');
  await proposal.getByRole('textbox', { name: '资产名称（每行一个）', exact: true }).fill('柜台');
  await proposal.getByLabel('场景分解图').setInputFiles({ name: '场景.png', mimeType: 'image/png', buffer: fixturePng });
  await proposal.getByLabel('独立资产图', { exact: false }).setInputFiles({ name: '柜台.png', mimeType: 'image/png', buffer: fixturePng });
  await proposal.getByRole('button', { name: '保存方案' }).click();
  await scenePanel.getByRole('img', { name: '柜台', exact: true }).waitFor();
  await page.reload();
  await scenePanel.getByRole('img', { name: '柜台', exact: true }).waitFor();
  await page.goto(sceneProjectUrl + '/models/model/counter');
  await page.getByRole('img', { name: '柜台完整概念图' }).waitFor();
  assert.equal(await page.locator('[data-edit-scene-breakdown]').count(), 0);
  await page.goto(sceneProjectUrl + '/models/concept/counter');
  const viewPanel = page.locator('[data-concept-views]');
  await viewPanel.getByRole('button', { name: '补充视角', exact: true }).click();
  const dialog = page.locator('#viewer');
  for (const op of ['添加视角', '重做此角度']) {
    await viewPanel.getByRole('button', { name: op, exact: true }).click();
    assert.equal(await dialog.getByText('根据主图自动补画').count(), 0);
    await dialog.locator('input[type=file]').setInputFiles({ name: '柜台左侧.png', mimeType: 'image/png', buffer: fixturePng });
    await dialog.getByRole('button', { name: '保存视角图' }).click();
    await dialog.waitFor({ state: 'hidden' });
  }
  await viewPanel.getByRole('button', { name: '选版本（2）' }).click();
  await dialog.getByRole('radio', { name: /主图 v1 · v1/ }).check();
  await dialog.getByRole('button', { name: '选用此版本' }).click();
  await viewPanel.getByRole('button', { name: '确认建模输入' }).click();
  await dialog.getByLabel('主图角度').selectOption('front');
  await dialog.getByRole('button', { name: '确认使用这组图' }).click();
  await viewPanel.getByText('已确认 · 2 张').waitFor();
  await page.reload();
  await viewPanel.getByText('已确认 · 2 张').waitFor();
  const currentAsset = () => studio.repo.get(sceneProject.id).spec.assets.find(a => a.id === 'counter');
  const confirmed = currentAsset().conceptViews;
  assert.equal(confirmed.primaryView, 'front');
  assert.equal(studio.repo.get(sceneProject.id).artifacts.find(f => f.id === confirmed.selected[0]).version, 1);
  await viewPanel.getByRole('button', { name: '调整建模视角' }).click();
  await viewPanel.getByRole('button', { name: '仅用主图', exact: true }).click();
  await dialog.getByRole('button', { name: '确认仅用主图' }).click();
  await viewPanel.getByText('已确认 · 1 张').waitFor();
  assert.deepEqual(currentAsset().conceptViews.selected, []);
  await page.goto(sceneProjectUrl + '/models/concept/machine');
  await viewPanel.getByRole('button', { name: '主图生成后先确认建模视角' }).click();
  await viewPanel.getByRole('button', { name: '恢复自动建模' }).waitFor();
  await page.reload();
  await viewPanel.getByRole('button', { name: '恢复自动建模' }).click();
  await viewPanel.getByRole('button', { name: '主图生成后先确认建模视角' }).waitFor();
  await page.goto(sceneProjectUrl + '/models/segment/counter');
  await page.waitForURL(sceneProjectUrl + '/models');
  await page.getByRole('heading', { name: '美术描述', exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('通过：需求 → 规划草稿 → 四项规格与全局对话 → 模型审核 → 地编手调与截图验收 → 导出。');
} finally {
  providerServer.closeAllConnections();
  await studio.close();
  await browser?.close();
  await new Promise(resolve => providerServer.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
