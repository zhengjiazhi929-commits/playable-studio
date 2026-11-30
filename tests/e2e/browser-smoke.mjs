import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { unzipSync } from 'fflate';
import { createStudio } from '../../apps/api/server.mjs';

const directory = await mkdtemp(join(tmpdir(), 'game-production-browser-'));
const studio = createStudio({ directory, env: {} });
let browser;

try {
  await new Promise((resolve, reject) => studio.server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + studio.server.address().port;
  browser = await chromium.launch({
    executablePath: process.env.CHROME_PATH || undefined,
    headless: true,
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  const page = await browser.newPage({ viewport: { width: 1360, height: 950 } });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(45_000);
  await page.goto(origin);
  assert.equal(await page.title(), '游戏制作平台 · Playable Studio');
  await page.getByRole('heading', { name: '游戏制作平台', exact: true }).waitFor();
  await page.getByRole('button', { name: '填入示例需求' }).click();
  await page.getByRole('button', { name: '创建项目' }).click();
  await page.getByRole('button', { name: '启动生产' }).click();

  // The backend-first model review has no page yet. Simulate the human's explicit
  // decision via its public API, then continue testing the existing scene UI.
  const projectId = page.url().split('/p/')[1].split('/')[0];
  const projectUrl = origin + '/api/projects/' + projectId;
  let ready = false;
  for (let i = 0; i < 400; i++) {
    const current = await (await page.request.get(projectUrl)).json();
    for (const asset of current.spec.assets) {
      if (asset.match?.status === 'review') {
        const decision = await page.request.post(projectUrl + '/matches', {
          data: { assetKey: asset.id, newModel: true },
        });
        assert.ok(decision.ok());
      }
      if (asset.modelCandidate?.status === 'pending') {
        const decision = await page.request.post(projectUrl + '/model-review', {
          data: {
            assetKey: asset.id,
            version: asset.modelCandidate.version,
            decision: 'approve',
          },
        });
        assert.ok(decision.ok());
      }
    }
    if (current.status === 'review') {
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  assert.ok(ready);
  await page.reload();
  const reviewScene = page.getByRole('link', { name: '检查美术场景' });
  await reviewScene.click();
  await page.getByText('三维预览 · 拖动旋转 / 滚轮缩放').waitFor();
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
  console.log('通过：浏览器提交需求 → 并行生产 → 真实模型预览 → 保存调整 → 截图验收 → 下载场景。');
} finally {
  await browser?.close();
  await studio.close();
  await rm(directory, { recursive: true, force: true });
}
