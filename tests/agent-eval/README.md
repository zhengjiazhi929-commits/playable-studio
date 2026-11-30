# 用需求单评估制作规划

运行 `npm run test:eval` 可用附带的示例比较本地解析结果与标注的模型名称、数量和分件。

要评估团队已有项目，按照 `sample.json` 的格式将原需求填入 `brief`。由美术或策划查看最终游戏，将可核实的模型填入 `expectedAssets`。运行 `STUDIO_EVAL_CASES=/绝对路径/项目标注.json npm run test:eval`。解析器只会收到需求正文，标注仅用于事后核对。外观与镜头效果仍由美术在项目中验收。
