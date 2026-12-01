import { compactSceneFields } from '../../../storage/model-geometry.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { strToU8, zipSync } from 'fflate';
import { buildNativeScene, stableUuid } from './native.mjs';
import { composeScene, readModel } from './portable.mjs';

const jsonBytes = value => strToU8(JSON.stringify(value, compactSceneFields, 2));
const extensionPath = 'extensions/studio-model-binding/';
const editor = {
  package_version: 2, name: 'studio-model-binding', version: '1.0.0', editor: '>=3.8.0 <3.9.0', main: './main.cjs',
  contributions: {
    menu: [{ path: 'i18n:menu.extension', label: '绑定美术场景模型', message: 'bind-models' }],
    messages: { 'bind-models': { methods: ['bindModels'] } },
    scene: { script: './scene.cjs' }
  }
};
const instructions = `# 美术场景交付包

**整场景.glb** 可直接在支持 glTF 2.0 的查看器或 DCC 中打开。每个物体保留可编辑的变换和交互锚点，已绑定的模型嵌入网格和材质。同一模型的多个实例共享网格。

## 在 Cocos Creator 3.8.8 中继续编辑

1. 解压后，在 Cocos Dashboard 添加含 package.json 的文件夹并打开，等待 Assets 导入完成。
2. 打开 assets/scenes/Studio.scene。原生节点包含相机、灯光、模型插槽及其占位体和 Interaction 锚点。
3. 在「扩展」菜单点击「绑定美术场景模型」。菜单未显示时，在扩展管理器的项目页签启用 studio-model-binding。绑定完成后保存场景（Cmd+S 或 Ctrl+S）。
4. 在 Studio Objects 下编辑实例的位置、旋转与交互锚点。扩展通过插槽 ID 绑定本次导出的模型版本。重复绑定会重新创建该插槽的 Studio Model 子树。请将需长期保留的自定义节点放在插槽或 Interaction 下。
5. 工程自带 studio-scene-bridge。扩展加载后，本地工作台即可检测到此编辑器。若扩展显示未启用，请在扩展管理器的项目页签启用一次。点「地编 → 引擎现场 → 同步当前场景到引擎」可写入当前打开的场景。

assets/models/ 内是本次场景使用的独立 GLB。studio-export.json 记录插槽、资产版本及文件路径。美术确认和材质微调可在绑定后的原生场景中进行。
`;

export async function createScenePackage(scene, title, loadModel, engine) {
  const files = {};
  const models = new Map();
  let totalBytes = 0;
  for (const item of scene.objects) {
    if (!item.modelUrl || models.has(item.modelUrl)) continue;
    if (typeof loadModel !== 'function') throw new Error('导出缺少模型读取工具。');
    const bytes = await loadModel(item.modelUrl);
    totalBytes += bytes?.byteLength || 0;
    if (totalBytes > 96 * 1024 * 1024) {
      throw Object.assign(new Error('导出使用的模型总量超过 96 MiB。'), { status: 422, code: 'SCENE_EXPORT_TOO_LARGE' });
    }
    const model = await readModel(bytes);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const file = 'assets/models/' + hash + '.glb';
    models.set(item.modelUrl, { ...model, file });
    files[file] = bytes;
  }
  const sceneUuid = stableUuid(JSON.stringify(['studio-scene', title, scene.objects.map(item => item.id)]));
  const manifest = {
    version: 1, title, sceneVersion: scene.version, sceneUuid, ...(scene.initialPhase && {initialPhase: scene.initialPhase}),
    objects: scene.objects.map(item => {
      const { modelUrl, ...fields } = item;
      const model = models.get(modelUrl);
      return { ...fields, slot: stableUuid(sceneUuid + '/slot/' + item.id), file: model?.file ?? null, sceneIndex: model?.sceneIndex ?? null };
    }),
    camera: scene.camera, light: scene.light
  };
  files['studio-export.json'] = jsonBytes({ ...manifest, engine });
  files['整场景.glb'] = await composeScene(scene, title, models);
  if (engine === 'unity') {
    files['README.md'] = strToU8('# Unity 场景交付\n\n连接 Unity 编辑器制作时，原生场景保存在项目当前打开的 .unity 文件中。此 ZIP 提供可移交的场景和资产。\n\n将「整场景.glb」导入已安装 glTFast 的 Unity 工程，再将导入的场景预制体放入 Hierarchy。「assets/models」保留每款独立模型，「studio-export.json」记录实例、模型版本、镜头与灯光。\n');
    return Buffer.from(zipSync(files, { level: 1 }));
  }
  files['package.json'] = jsonBytes({ name: 'game-production-scene', version: '3.0.0', uuid: stableUuid(sceneUuid + '/project'), creator: { version: '3.8.8' } });
  files['assets/scenes/Studio.scene'] = jsonBytes(buildNativeScene(scene, sceneUuid));
  files['assets/scenes/Studio.scene.meta'] = jsonBytes({
    ver: '1.1.27', importer: 'scene', imported: true, uuid: sceneUuid, files: ['.json'], subMetas: {}, userData: {}
  });
  files[extensionPath + 'package.json'] = jsonBytes(editor);
  files[extensionPath + 'main.cjs'] = await readFile(new URL('editor-main.cjs', import.meta.url));
  files[extensionPath + 'scene.cjs'] = await readFile(new URL('editor-scene.cjs', import.meta.url));
  for (const name of ['package.json', 'main.cjs', 'scene.cjs']) {
    files['extensions/studio-scene-bridge/' + name] = await readFile(new URL('../../mcp/cocos-studio-bridge/' + name, import.meta.url));
  }
  files['README.md'] = strToU8(instructions);
  return Buffer.from(zipSync(files, { level: 1 }));
}
