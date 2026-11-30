# Playable Studio 的 Unity 地编桥

团队可将此包随 Unity 6 工程分发。在工作台仓库根目录运行 `npm run setup:editor -- unity "/path/to/UnityProject" --upgrade`，把生成的 `Packages/com.playablestudio.scene-bridge/` 提交到游戏工程。命令会为工程里已有的 1.0.0 版创建备份。Unity 会从工程加载此包并解析 glTFast 与 Newtonsoft JSON 依赖。glTFast 将 GLB 导入为包含网格、材质与纹理的原生预制体。[Unity 内嵌包说明](https://docs.unity3d.com/6000.0/Documentation/Manual/upm-embed.html) · [glTFast 导入文档](https://docs.unity3d.com/Packages/com.unity.cloud.gltfast@6.21/manual/ImportEditor.html)

1. 在目标工程打开一个 3D 场景，保存到 `Assets`。
2. 等 Unity 完成包导入与脚本编译，桥接会自动启动。打开工作台的「服务连接」查看状态。默认地址是 `http://127.0.0.1:4397/mcp`。
3. 在工作台创建项目时选择 Unity。自定义端口时，编辑器使用 `STUDIO_UNITY_BRIDGE_PORT`，工作台用 `STUDIO_UNITY_MCP_URL` 指向该端口。有鉴权需求时，两端设置相同的 `STUDIO_UNITY_MCP_KEY`。
4. 将人工添加的长期节点放在实例、交互锚点或 `Studio Visual` 挂点下。工作台替换获批模型时，会保留这些节点，以及实例的高度、旋转和缩放。旧模型存在预制体覆盖时，先在编辑器处理这些修改，再替换外观。
5. 需要临时断开或重新连接时，使用 **Tools → Playable Studio → Stop Unity Bridge / Start Unity Bridge**。

场景编辑只能在编辑模式下进行。读取会采集插槽、锚点、镜头和主光源的真实状态。写入检查当前场景路径、版本与已保存状态，随后通过 Unity Undo 记录局部修改并保存目标场景。其他同时加载的场景也可能出现在镜头中，其保存状态和依赖资产会计入版本。

模型文件位于 `Assets/PlayableStudioModels`，文件名取自内容摘要。目标镜头输出 640 × 360 的 PNG。工作台使用 glTF 坐标和 YZX 欧拉角，桥接会转换到 Unity 坐标。主光照度在 HDRP 中按 lux 写入，常规 URP 和内置管线按 64000 lux 对应强度 1 换算。

## 原生编辑器验收

在仓库内运行以下命令，参数使用本机已获授权的 Unity 6 可执行文件。测试会创建独立临时工程、导入烤箱 GLB、检查人工节点和锚点、验证版本冲突、重开场景并输出真实相机 PNG。临时目录中保留场景、截图和编辑器日志。

```sh
node capabilities/mcp/unity-studio-bridge/Tests~/editor-smoke.mjs "/path/to/Unity"
```
