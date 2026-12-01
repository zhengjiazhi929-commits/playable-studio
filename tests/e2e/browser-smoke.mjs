import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { unzipSync } from 'fflate';
import { createStudio } from '../../apps/api/server.mjs';

const directory = await mkdtemp(join(tmpdir(), 'game-production-browser-'));
const studio = createStudio({ directory, env: { STUDIO_MODEL_SETTINGS_KEY_FILE: join(directory, 'test-settings.key') } });
let browser;

try {
  await new Promise((resolve, reject) => studio.server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + studio.server.address().port;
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
  await openModelSettings();
  await page.getByRole('button', { name: '添加服务' }).click();
  await page.getByLabel('服务名称').fill('浏览器测试网关');
  await page.getByLabel('API 根地址').fill(origin + '/mock');
  await page.getByLabel('API Key').fill('browser-test-only');
  await page.getByLabel('并发上限').fill('3');
  await page.getByLabel('需求解析与项目规划的服务').selectOption({ label: '浏览器测试网关' });
  await page.getByLabel('需求解析与项目规划的模型 ID').fill('planning-test');
  await page.getByRole('button', { name: '保存模型设置' }).click();
  await page.locator('#viewer').waitFor({ state:'hidden' });
  await openModelSettings();
  assert.equal(await page.getByLabel('需求解析与项目规划的模型 ID').inputValue(), 'planning-test');
  assert.equal(await page.getByLabel('API Key').inputValue(), '');
  assert.equal(await page.getByLabel('并发上限').inputValue(), '3');
  await page.getByLabel('需求解析与项目规划的服务').selectOption('');
  await page.getByRole('button', { name: '移除服务' }).click();
  await page.getByRole('button', { name: '保存模型设置' }).click();
  await page.locator('#viewer').waitFor({ state:'hidden' });
  const modelSettings = await (await page.request.get(origin + '/api/model-settings')).json();
  assert.equal(modelSettings.providers.length, 0);
  assert.deepEqual(Object.keys(modelSettings.stages).sort(), ['brief', 'concept', 'model', 'planning', 'scene']);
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
  const modelSteps = page.locator('#project-nav .nav-sub').getByRole('link');
  await page.locator('#project-nav').getByRole('link', { name: '2D 概念图', exact: true }).waitFor();
  assert.deepEqual(await modelSteps.allTextContents(), ['美术描述', '2D 概念图', '3D 模型', '引擎与材质', '美术验收']);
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
  console.log('通过：需求 → 规划草稿 → 四项规格与全局对话 → 模型审核 → 地编手调与截图验收 → 导出。');
} finally {
  await browser?.close();
  await studio.close();
  await rm(directory, { recursive: true, force: true });
}
