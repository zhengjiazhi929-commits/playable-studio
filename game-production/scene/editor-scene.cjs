'use strict';
module.paths.push(require('node:path').join(Editor.App.path, 'node_modules'));
exports.methods = {
  async bindModels(sceneUuid, bindings) {
    const { director, assetManager, Prefab, instantiate } = require('cc');
    const scene = director.getScene();
    if (!scene || (scene.uuid !== sceneUuid && scene._id !== sceneUuid)) throw new Error('请先打开本次导出的 assets/scenes/Studio.scene。');
    const stage = scene.getChildByName('Studio Objects');
    if (!stage) throw new Error('找不到场景的 Studio Objects。');
    const byId = new Map(stage.children.map(slot => [slot.uuid, slot]));
    const loads = new Map();
    const prepared = [];
    try {
      for (const binding of bindings) {
        const mount = byId.get(binding.slot)?.getChildByName('Studio Visual');
        if (!mount) throw new Error('场景缺少对应的模型插槽：' + binding.slot);
        if (!loads.has(binding.uuid)) {
          loads.set(binding.uuid, new Promise((resolve, reject) => {
            assetManager.loadAny({ uuid: binding.uuid, type: Prefab }, (error, prefab) => {
              if (error) reject(error);
              else if (!(prefab instanceof Prefab)) reject(new Error('模型子资源不是 Prefab。'));
              else resolve(prefab);
            });
          }));
        }
        const node = instantiate(await loads.get(binding.uuid));
        node.name = 'Studio Model';
        prepared.push({ mount, node });
      }
    } catch (error) {
      for (const { node } of prepared) node.destroy();
      throw error;
    }
    for (const { mount, node } of prepared) {
      for (const child of [...mount.children]) {
        if (child.name === 'Placeholder' || child.name === 'Studio Model') {
          child.removeFromParent();
          child.destroy();
        }
      }
      mount.addChild(node);
    }
    return prepared.length;
  }
};
exports.load = () => {};
exports.unload = () => {};
