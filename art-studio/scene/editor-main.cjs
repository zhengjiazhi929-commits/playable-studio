'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Loaded only by the installed Cocos editor extension.
exports.methods = {
  async bindModels() {
    const manifest = JSON.parse(fs.readFileSync(path.join(Editor.Project.path, 'studio-export.json'), 'utf8'));
    const prefabs = new Map();
    const bindings = [];
    for (const item of manifest.objects.filter(entry => entry.file)) {
      if (!prefabs.has(item.file)) {
        const url = 'db://' + item.file;
        const uuid = await Editor.Message.request('asset-db', 'query-uuid', url);
        const meta = uuid && await Editor.Message.request('asset-db', 'query-asset-meta', uuid);
        const sub = Object.values(meta?.subMetas || {}).find(asset => asset.importer === 'gltf-scene' && asset.userData?.gltfIndex === item.sceneIndex);
        if (!sub?.uuid) throw new Error('模型尚未完成导入，或缺少模型场景子资源：' + url);
        prefabs.set(item.file, sub.uuid);
      }
      bindings.push({ slot: item.slot, uuid: prefabs.get(item.file) });
    }
    const count = await Editor.Message.request('scene', 'execute-scene-script', {
      name: 'studio-model-binding', method: 'bindModels', args: [manifest.sceneUuid, bindings]
    });
    if (count) await Editor.Message.request('scene', 'snapshot');
    console.log('已绑定 ' + count + ' 个模型。请保存场景。');
  }
};
exports.load = () => {};
exports.unload = () => {};
