# Playable Studio

| 应用 | 用途 | 本地启动 |
| --- | --- | --- |
| [游戏制作平台](./game-production/README.md) | 从策划需求单到资产清单、3D 模型、可编辑场景和美术验收。玩法开发角色已预留。 | 在 `game-production/` 运行 `npm ci`、`npm start`，访问 4388 端口。 |
| [早期试玩原型](./prototypes/playable-demo/README.md) | 在浏览器验证取货、搬运、交付等玩法，导出 Cocos 工程。 | 在 `prototypes/playable-demo/` 运行 `npm ci`、`npm run dev`，访问 4327 端口。 |

平台的 [Agent](./game-production/agents/) 按角色组织，[生产流程](./game-production/workflows/) 定义任务的先后、并行和人工审核点，[后端编排器](./game-production/core/orchestrator.mjs) 根据这些条件安排执行。资产如何检索见 [资产库](./game-production/assets/)，数据库和文件如何保存见 [存储实现](./game-production/storage/)。
