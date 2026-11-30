# Playable Studio · 游戏制作平台

把策划需求单转成资产清单、模型和可编辑场景。首版支持本地完整试跑，以及按接口协议接入公司的模型与媒体服务。

## 本地使用

### 启动工作台

如果这台电脑的工作台已经在运行，直接用浏览器打开[本地工作台](http://127.0.0.1:4388/)。如果服务已停止，在平台源码目录（含 `package.json` 和 `package-lock.json`）打开终端，执行 `npm start`。使用期间保持终端开启，结束时按 `Ctrl+C` 停止服务。

第一次在这台电脑上运行时，先安装 Node.js 22.13 或更高版本，再在平台源码目录执行以下命令。

```sh
npm ci
npm start
```

### 连接这台电脑上的 Cocos 或 Unity

1. 安装游戏工程使用的编辑器，支持 Cocos Creator 3.8.x 和 Unity 6。工作台与编辑器运行在同一台电脑上。
2. **每个游戏工程准备一次插件。** 平台导出的 Cocos 工程已带插件。团队工程已包含插件时，直接进入下一步。首次接入其他工程时，在**平台源码目录**的终端中按引擎选一条命令，把引号内的路径换为**游戏工程的根目录**。如果工作台正占用终端，可另开一个终端。

   ```sh
   npm run setup:editor -- cocos "/path/to/CocosProject" --upgrade
   npm run setup:editor -- unity "/path/to/UnityProject" --upgrade
   ```

3. 用编辑器打开这个游戏工程，再打开并保存目标场景。Unity 首次打开时，等待依赖导入与脚本编译完成。若 Cocos 显示插件未启用，在「扩展 → 扩展管理器」的项目页启用 `studio-scene-bridge`。插件加载后会自动启动。一次打开一个要连接的同类工程。
4. 在工作台点「服务连接」，确认所选编辑器显示**已连接**。工作台已有场景后，进入「地编 → 引擎现场」，点「同步当前场景到引擎」。这会写入编辑器当前打开的场景，成功后可看到已保存的场景版本和路径。

团队分发时，把插件目录提交到**游戏工程或游戏模板仓库**。Cocos 对应 `extensions/studio-scene-bridge/`，Unity 对应 `Packages/com.playablestudio.scene-bridge/`。同事拉取这个工程即可从第 3 步开始。已有 1.0.0 版插件时，`--upgrade` 会在游戏工程根目录的 `.playable-studio-backup-*/` 保留旧插件。有团队定制时，提交前可从备份合入。[Cocos 工程扩展说明](https://docs.cocos.com/creator/3.8/manual/en/editor/extension/install.html) · [Unity 插件说明](./capabilities/mcp/unity-studio-bridge/README.md)

### 换到另一台电脑

1. **带上平台源码。** 拷贝平台源码 ZIP，也可以在这个 GitHub 仓库的首页点 **Code → Download ZIP**。在新电脑解压，进入含 `package.json` 的目录，按上面的「启动工作台」步骤准备 Node.js 和运行 `npm ci`。
2. **带上游戏工程。** 要继续在原工程中地编，拷贝整个游戏工程，或从游戏工程仓库拉取带插件的版本。若准备使用一个全新的游戏工程，按上面的「连接这台电脑上的 Cocos 或 Unity」安装一次插件。
3. **按需迁移已有项目和资产。** 如需带走工作台里的项目记录、已入库模型和图片，先停止两台电脑上的工作台，把旧电脑的整个隐藏目录 `.art-data/` 复制到新电脑的平台源码目录。若新电脑已有数据，先把原目录移开备份。使用 `STUDIO_DATA_DIR` 时，复制该设置指向的实际数据目录，并在新电脑指向迁移后的目录。
4. **按需恢复本机服务。** 想继续使用 BGE 中文资产检索时，在新电脑准备 Python 3.9–3.12、curl 和网络连接，再执行 `npm run setup:bge`。使用公司服务时，从 `.env.example` 建立新电脑的 `.env`，填好对应服务的配置。
5. 在新电脑运行 `npm start`，用**新电脑的浏览器**打开[本地工作台](http://127.0.0.1:4388/)。需要连编辑器时，打开新电脑上的游戏工程，在「服务连接」查看状态。

### 开始制作

首页支持直接描述游戏，也可以导入 DOCX、TXT 或 Markdown 需求单。选择 Cocos Creator 或 Unity，点击「生成项目规格」。第一次体验可以先点「填入示例需求」，也可以从「继续已有项目」回到之前的进度。

- **项目规格**可分别核对玩法规则、资产清单、场景要求和验收标准。资产清单显示复用、新做和需要人工确认的模型。确认后点击「开始制作」，模型制作和地编即可并行。
- **项目对话**贯穿规格、模型和地编页面。本地样例支持查询项目进度、补充指定规格、调整数量、提交模型返修或地编意见等操作，完整对话记录保存在项目中。
- **3D 模型制作**可查看批量美术描述、各模型概念图、分件、模型及导入检查。支持按模型反馈、查看图片历史、上传手改文件、在内置查看器预览 GLB 与美术验收。精细图像编辑可下载后修改再回传，模型可用 Blender 修改。
- **地编**显示当前工作、等待项、已有灰盒及正式模型。美术可查看镜头、调整物件、反馈返修和确认场景。本地场景支持浏览器抓图或上传截图，已连接的引擎项目采用编辑器的目标镜头回执。通过验收后，场景快照与截图会归档。导出的 ZIP 包含场景 GLB 和独立模型，Cocos 还包含可编辑工程，Unity 原生场景保存在对应的 Unity 工程。

本地模式用规则解析中文，生成可查看、可导入的程序化道具以验证流程。公司美术效果要用真实参考图和真实生成服务验收。对词表以外的物品，本地模式可以在需求末尾写一行「资产：甜点盘、吐司篮」。这类物件使用通用占位造型。

## 源码导航

| 目录 | 内容 |
| --- | --- |
| [apps/api](./apps/api/) · [apps/web](./apps/web/) | 后端入口及项目、资产接口；工作台页面和三维预览。 |
| [agents](./agents/) | 制作规划、模型制作和地编的决策与执行。玩法开发角色预留。 |
| [workflows](./workflows/) · [core](./core/) | 项目、单模型和场景的生产顺序；调度、任务状态、角色上下文、工具约束和事件。 |
| [capabilities](./capabilities/) | 文档、媒体与场景工具，公司风格 Skill、模型网关、引擎 MCP 客户端及 Cocos / Unity 编辑器扩展。 |
| [assets](./assets/) | 上传模型、版本目录、Embedding 及候选检索。规划 Agent 决定复用版本，地编按版本把模型装入实例。 |
| [review](./review/) | 单模型的美术意见与返修，场景实例核对、截图与验收留档。 |
| [storage](./storage/) | SQLite 保存项目和资产卡等记录；模型文件和图片按内容哈希保存在本机。 |
| [tests](./tests/) | 单元、跨模块、浏览器端到端测试及制作规划评估。 |

## 制作流程

| 负责人 | 输入与职责 | 产物 |
| --- | --- | --- |
| 制作规划 Agent | 解析策划原文与验收条件，逐项检索目录，以资产卡核对配色、用途、分件和风格；明确不符或指定新做时交给 3D 制作，证据不足时请人决定 | 带稳定 ID 的规格、按实例列出的场景清单、复用版本与待做模型 |
| 3D 美术 Agent | 只接待做模型。读取风格 Skill、项目参考图和要求，依次生成美术描述、概念图、必要的分件图和 GLB，并核查材质、几何及独立部件 | 带版本的模型、概念图、分件图、校验证据 |
| 地编 Agent | 需求解析后即可用占位模型搭建布局、镜头与灯光。正式模型获准后更新外观，按实例核对种类、数量、文件和版本。接入引擎后可按美术反馈局部调整 | 可编辑场景、镜头、灯光、场景检查报告与导出包 |
| 玩法开发 Worker | 预留角色，首版关闭 | 后续接玩法实现与试玩验收 |

三个 Agent 由后端编排器调度。每款资产独立检索、确认和排产。烤箱是否复用尚待决定时，柜台制作与占位场景都能继续。程序检查 GLB 的材质、几何和指定分件。若缺少独立炉门，程序将原因交给 3D Agent 有限次返修。结构通过后由美术看外观，选择采用、退回或提交手改模型。手改模型通过结构校验后直接采用。

## 资产、上下文与恢复

- SQLite 存项目原文、结构化规格、任务状态、远端生成任务 ID、事件和验收记录。模型与图片按内容哈希保存，同一内容复用同一份文件。项目资产引用保留具体版本。
- 资产目录把关键词与语义相似度结合起来排序。安装本地 BGE 后，目录搜索和规划 Agent 的资产检索共用它。公司项目可以单独配置网关 Embedding，样例资产不会进入公司项目的候选。
- 任务上下文按角色组装。3D Worker 读取当前对象、分件、风格、参考图及上轮问题。地编读取实例和布局规格。项目原始资料、版本和历史决策都可以在工作台查回。
- 服务启动时从 SQLite 恢复中断任务。外部媒体任务先记录稳定的幂等键，收到任务 ID 后通过轮询取结果。公司适配器必须支持同一幂等键返回同一任务。人工重试终态失败任务会消耗一次新的生成机会。
- 默认服务只监听本机，数据保存在 `.art-data/`。可用 `STUDIO_DATA_DIR` 指定其他目录。备份时请先停止服务并复制整个目录，包含 SQLite 和文件内容。项目和凭证均不提交到仓库。
- 升级已有工作区后，在仓库根目录运行 `npm start`。启动时分别查找数据库和 `.env`，依次使用根目录、原 `game-production/`、更早的 `art-studio/` 中已有的文件。

### 本地中文资产检索

首次安装需要 Python 3.9–3.12、curl 和网络连接。在仓库根目录运行 `npm run setup:bge`，再启动工作台。在首页的「服务连接」里可查看本地检索模型，在「资产目录」搜索后可看到本次使用的方法。

工作台使用 [BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5) 对资产名称、标签、部件与描述做本地向量检索。默认安装在 `~/.cache/playable-studio/bge-small-zh-v1.5`，查询和资产内容在本机编码。现有资产会在首次检索时生成 BGE 向量并缓存，切换模型后无需重新上传 GLB。未安装 BGE 时，macOS 可使用系统中文句向量，其他本地环境可使用关键词检索。

## 配置公司服务

复制 `.env.example` 为 `.env` 后填写本机配置并重启。界面会标明已配置的服务；是否能实际生成需通过当前项目运行来验证。

| 配置 | 接口要求 |
| --- | --- |
| `STUDIO_MODEL_URL`、`STUDIO_MODEL_KEY`、`STUDIO_MODEL` | 兼容 `POST chat/completions` 且支持 JSON 输出。美术描述请求需要视觉输入，会附项目选择的真实图片。 |
| `STUDIO_SCENE_MODEL` | 填写公司网关实际分配的地编模型 ID，例如公司开通的 GPT-6.2 Astra。实时地编要求网关支持带图输入和指定函数的工具调用。 |
| `STUDIO_EMBEDDING_MODEL` | 公司项目通过同一网关的 `POST embeddings` 生成查询和资产卡片向量。留空时使用本机可用的语义检索模型。 |
| `STUDIO_ART_URL`、`STUDIO_ART_KEY` | 公司媒体适配器。支持概念图、组件拆分和图生 3D 三种任务，使用下述协议。 |
| `STUDIO_ENGINE_MCP_URL`、`STUDIO_ENGINE_MCP_KEY` | 可选的编辑器 HTTP MCP 地址和令牌。公司模式配置桥后，制作任务会自动连接已运行的桥，先搭占位场景，正式模型就绪后绑定。 |
| `STUDIO_COCOS_MCP_URL`、`STUDIO_UNITY_MCP_URL` | 工作台内置两个本机地址，可以直接查看连接状态或手动同步。使用自定义地址，或需要公司项目自动通过引擎制作场景时，填写对应引擎的地址。创建项目时选择的引擎会保存在项目中。 |
| `STUDIO_COCOS_MCP_KEY`、`STUDIO_UNITY_MCP_KEY` | 可选的各引擎令牌。显式指定地址时也可沿用通用令牌。默认端口只使用对应引擎的专用令牌。 |

公司模式新建项目时需选参考图、填写风格版本，可以贴公司规范。示例图仅作演示。上游厂商协议有差异，具体厂商接入需在公司侧适配。测试包含模拟网关；真实公司凭证和原生编辑器联调仍需在目标环境完成。

### 媒体任务协议

`POST {STUDIO_ART_URL}/jobs` 带 `Authorization: Bearer …` 和 `Idempotency-Key`。请求体包含 `stage`（`concept`、`segment` 或 `model`）、`asset` 与 `inputs`。每条输入含 `role`、`mime` 和实际图片的 `base64`，分件另含 `part`。公司适配器负责把这三种任务调用到实际供应商。

返回 `{id,status,files?,error?}`，状态为 `waiting`、`done` 或 `failed`。使用 `GET /jobs/{id}` 查询已提交任务。完成后每个文件包含 `mime` 与 `base64` 或可下载的同源 `url`。拆分结果须逐项提供规格中的 `part`，模型需返回自包含 GLB 2.0。外部贴图和压缩网格的导入能力以校验结果为准。

### 规划工作台接口

新建项目后，工作台在 `/api/projects/{项目ID}` 下调用以下接口。

| 操作 | 接口与结果 |
| --- | --- |
| 首轮规划 | `POST /plan` 生成四项规格并检索已有模型。项目保持草稿，再次请求可取回已有结果。 |
| 修改规格 | `PATCH /spec` 提交 `section`、`values` 和当前规格的 `version`。可修改玩法、资产、场景要求或验收标准。 |
| 项目对话 | `POST /conversation` 提交 `text` 和 `requestId`。可选 `target` 指定修改对象，模型返修带 `assetKey` 和候选版本 `version`。同一请求重试沿用原 `requestId`。 |
| 确认制作 | `POST /start` 按已确认的规格安排模型与地编任务。 |

### 美术审核与返修接口

以下路径均以 `/api/projects/{项目ID}` 为前缀。读取项目即可取得资产键、候选 GLB 地址和当前版本号。

| 操作 | 请求和结果 |
| --- | --- |
| 查看候选模型 | `GET /api/projects/{项目ID}`。找到 `spec.assets[].modelCandidate`，打开其 `url` 查看该版 GLB。 |
| 决定模型去向 | `POST /model-review`，提交 `assetKey`、候选 `version` 及 `decision`。采用填 `approve`。返修填 `revise` 和 `feedback`，可选起点 `concept`、`segment` 或 `model`，放在 `fromStage`。手改后先通过 `POST /api/library` 上传 GLB，再用 `adopt` 提交其 `assetId` 和 `assetVersion`。 |
| 给地编反馈 | `POST /scene-agent`，提交当前场景 `version`、`mode: "feedback"`、`feedback` 和可调整的实例 `editableIds`。可附 `lockedIds`，或单独用 `allowCamera`、`allowLight` 授权调整。验收时使用返回的新版本和截图。 |
| 采用引擎中手调的现场 | `POST /scene-agent`，提交 `version` 和 `mode: "adopt"`。读取编辑器现场、核对模型、抓取当前目标镜头并归档，一次完成。 |
| 确认当前场景 | `POST /approve`，提交场景 `version` 与实际查看的 `witnessUrl`。本地可同时传 `image: {dataUrl: "..."}`，或先用 `POST /witness` 存图。同版本替换待审截图须携带旧图的 `expectedWitnessUrl`。引擎项目验收前会再次核对现场版本。 |
| 查看历史 | `GET /approvals` 返回各次通过的版本、当时的场景快照与截图地址。旧项目升级时仅归档仍然保存的验收证据。 |

### 在地编进行中查看、反馈与手调

以下操作都在同一项目中进行。地编暂停期间，其他模型可以继续制作、审核。引擎中的改动按批提交。美术可以打开当前工程的目标场景，在编辑器中看每批结果。

| 操作 | 后端行为 |
| --- | --- |
| 查看进度和第一张图 | `GET /api/projects/{项目ID}` 返回 `sceneProgress.stage`、`label` 和时间；引擎已读回时可获得场景路径。首次布局完成后读取 `grayboxWitness.url`。该图片始终对应首版；`source: "engine"` 表示引擎主镜头，`"local-layout"` 表示离线灰盒示意。后续引擎帧在 `witness` 中。 |
| 给进行中的场景提意见 | `POST /scene-feedback` 提交 `feedback` 和一个可选的 `requestId`。首版布局尚未开始时，意见写入场景要求。首版可见后，请带上 `version` 和目标实例 `editableIds`，调整镜头或灯光时传 `allowCamera` 或 `allowLight`。反馈记录在 `sceneFeedback` 中。接口先返回已记录的意见。引擎空闲后按最新现场执行，可从该意见的 `resultVersion` 读取完成后的场景版本。 |
| 暂停并接手 | `POST /scene-control` 传 `{"action":"pause"}`。读取 `sceneControl.state`。值为 `pausing` 时，先让已经发出的批次结束；变为 `paused` 后，美术可以直接在编辑器调整并保存场景。刷新或重启工作台都会保留暂停状态。 |
| 交回 Agent | `POST /scene-control` 传 `{"action":"resume"}`。已连接的工程会读回美术保存的位置、镜头和灯光，接着处理剩余任务。最终场景的验收仍走 `/approve` 或原有的 `/scene-agent` 验收操作。 |

接管请求可携带 `expectedRevision`（取自 `sceneControl.revision`）以及 `requestId`。网络重试请复用同一个请求标识。场景版本冲突时重新读取项目。离线模式可以执行「把烤箱往右挪一点」这类明确的单物件平移。复杂意见标为 `manual`，可以用 `PATCH /scene` 提交 `version`、`feedbackId` 和经授权的 `changes`、`camera` 或 `light`。美术确认当前摆放已满足意见时，可改传 `keepCurrent: true` 保留该版本。模型网关和引擎桥均已配置的公司项目可由地编 Agent 处理自然语言调整。

### 制作中接手单个模型

`POST /api/projects/{项目ID}/model-production` 接受 `assetKey`、`expectedRevision` 和 `action`。从项目的 `spec.assets[]` 读取该资产的 `productionRevision`，首次尚无此字段时传 `0`。每次成功操作后使用返回的新版本号。遇到 `409` 时重新读取项目，避免覆盖其他人刚提交的修改。

| 操作 | 提交内容 | 后续行为 |
| --- | --- | --- |
| 暂停 | `action: "pause"` | 该资产暂停并保留已有产物，其他资产可继续。服务重启后仍保持暂停。供应商已受理的任务可能继续运行，其迟到结果不会推进已暂停或改版的资产。 |
| 原样继续 | `action: "resume"` | 从暂停处继续，已记录的供应商任务可以接着查询。 |
| 按意见返工 | `action: "revise"`、`feedback`，可选 `fromStage` | 公司模式下，3D Agent 结合当前概念图、组件和可用的模型视图判断先改哪一步。证据不足时返回 `422 REVISION_CLARIFICATION_REQUIRED`，美术可补充意见或指定起点。本地模式支持明确指定阶段或含义清楚的阶段反馈。 |
| 采用手改产物 | `action: "adopt"`、`stage`、`baseArtifactId` 及下表的内容 | 保存为该资产的新版本，使用手改内容继续后续步骤。单个分件的修改会保留其他分件。 |

先暂停，再选择继续、返工或采用。编辑时保存当前产物的 `id` 作为 `baseArtifactId`。可在项目 `artifacts` 中按 `assetKey`、`kind` 和分件的 `part` 找到最新且未标记 `superseded` 的产物。

| 手改阶段 | 附加内容 |
| --- | --- |
| 美术描述 `brief` | `description`，填写修改后的完整描述 |
| 概念图 `concept` | `image: {dataUrl: "..."}`，提交改好的图片 |
| 分件图 `segment` | `part` 填规格中的分件名，`image` 提交该分件改好的图片 |
| 模型 `model` | 先通过 `POST /api/library` 上传 GLB，再提交 `assetId` 和 `assetVersion`。后端校验通过即采用，可继续替换场景占位或上一版模型。 |

### 编辑器接口与导出

工作台默认检测本机 Cocos 的 4396 端口和 Unity 的 4397 端口。两个引擎都通过 `art_read_scene` 读取现场、`art_edit_scene` 提交带预期版本的修改，再读回结果并用 `art_capture_camera` 截取目标镜头。后端校验本次可修改的对象、镜头与灯光。连接 Unity 时，编辑结果直接保存在所选工程的原生场景中；Unity 项目的 ZIP 提供整场景 GLB、独立模型和实例清单。Cocos 项目的 ZIP 另外包含可编辑的 Creator 工程。

## 测试

```sh
npm test
```

测试覆盖模型和分件产物、工具协议、资产混合复用、场景替换、版本冲突、人工验收、持久化和工程导出。浏览器回归使用临时数据库，运行 `npx playwright install chromium` 后执行 `npm run test:browser`；也可以用 `CHROME_PATH` 指向本机 Chrome 可执行文件。

运行 `npm run test:eval` 可核对本地规划提取出的物件、数量及分件。仓库附带一个示例；团队可用原需求和美术从成品整理的标注替换它。见[评估说明](./tests/agent-eval/README.md)。

首页的烘焙厨房插画由 ImageGen 为示例入口生成。实际场景预览来自本次生产管线输出的 GLB。
