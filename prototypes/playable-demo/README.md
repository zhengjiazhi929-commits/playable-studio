# Playable Studio · 可试玩原型

这个独立原型验证固定玩法模板、浏览器试玩和 Cocos 工程导出。当前游戏制作平台位于 [game-production/](../../game-production/README.md)。

把一份策划需求整理成可编辑的玩法、资产和布局，在浏览器中试玩，再导出可交给开发的 Cocos Creator 3.8 工程。首版提供「取货、搬运、交付」玩法模板与原创烘焙工坊示例。

## 本机运行

需要 Node.js 22.13 或更高版本及 npm。从仓库根目录运行以下命令。

```sh
cd prototypes/playable-demo
npm ci
npm run dev
```

打开 [本机工作台](http://127.0.0.1:4327/)。首次使用无需配置 API，也无需安装或启动 Cocos。项目保存在当前浏览器、当前站点的本地存储中。切换浏览器或清空网站数据会影响草稿；可导出工程备份已生成的版本。

## 验证一张需求单

1. 在示例中打开「试玩」，点击工作站取货，再点击柜台交付，达成目标后可重玩。桌面也支持键盘移动。
2. 新建项目，在「需求单」粘贴文字或导入 TXT、Markdown、可提取文字的 PDF、DOCX。本地解析通过关键词提取可识别的对象和数值，其余采用模板默认值，供策划核对。
3. 在「玩法规格」调整目标、携带上限、每次交付奖励和取货方式，在「场景编辑」选择对象，修改摆放、颜色和角色。「生成试玩」会保存独立的可玩快照，可继续编辑草稿。
4. 试玩后导出工程 ZIP。包内含原生场景、材质、行为脚本及生成时使用的规格；如需二次制作，由开发手动用 Cocos Creator 3.8 打开。浏览器试玩与原生工程使用同一份参数。
5. 在「资产库」可给道具添加参考图并整理资产。配置图生 3D 服务后可提交任务、查看进度、下载 GLB，在引擎中手动替换。广告渠道打包及审核属于后续里程碑。

## 可选服务

在原型目录复制 `.env.example` 为 `.env`，在本机填写并重启服务。旧版升级时，原型目录没有 `.env` 就继续读取仓库根目录的旧配置。公司模型网关使用 `MODEL_BASE_URL`（包含 `/v1` 等接口前缀）、`MODEL_NAME` 和 `MODEL_API_KEY`，需兼容 Chat Completions 的 JSON 输出。`MESHY_API_KEY` 用于 Meshy 图生 3D。密钥仅由本地 Node 服务读取。点击模型解析会发送该项目的需求文字，提交图生 3D 会发送选定图片，相关计费取决于服务提供方。

## 验证与构建

```sh
npm test
npm run build
npm start
```

停止开发服务后运行 `npm start`，可在同一地址查看生产构建。默认仅监听本机。Node 测试覆盖需求提取、数据保存、玩法计数、Cocos 工程结构及可选服务接口。网关和 Meshy 接口测试使用模拟响应。

## 源码分布

| 位置 | 内容 |
| --- | --- |
| `src/App.jsx`、`EditorPanels.jsx`、`AssetPanel.jsx` | 项目、需求、规格与资产工作界面 |
| `src/model.js` | 需求文件读取、本地提取、规格验证、本机保存 |
| `src/Playfield.jsx`、`src/workshop.js` | Three.js 等距场景和可交互玩法 |
| `src/engineExport.js`、`src/project-template/` | Cocos 场景、材质、玩法脚本与工程 ZIP |
| `server/index.mjs` | 本地模型网关与图生 3D 适配 |
