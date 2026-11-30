# Playable Studio

[游戏制作平台](./game-production/README.md) 将策划需求单转为资产清单、3D 模型和可编辑场景，由美术验收交付。玩法开发角色已预留。

## 本地启动

```sh
cd game-production
npm ci
npm start
```

打开[本地工作台](http://127.0.0.1:4388/)。

平台的 [Agent](./game-production/agents/) 按角色组织，[生产流程](./game-production/workflows/) 定义任务的先后、并行和人工审核点，[后端编排器](./game-production/core/orchestrator.mjs) 根据这些条件安排执行。资产如何检索见 [资产库](./game-production/assets/)，数据库和文件如何保存见 [存储实现](./game-production/storage/)。
