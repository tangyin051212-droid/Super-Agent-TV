# 自由画布节点

从工作区的「自由画布」打开编辑器，也可以双击已有的自由画布节点。模型清单按实际底图、区域、文字与引用过滤，支持本地 ComfyUI 与已配置的图片供应商。

## Agent / MCP 精细控制

先用 `getNodeTools` 查本节点的函数，再用 `nodeTools` 调用。`node:getCanvasState` 返回构图与 revision。`node:editCanvas` 使用 expectedRevision 和 operations 批量更新底图、图层、笔迹、文字、选区和提示词。`node:setCanvasView` 控制工具和视口。`node:canvasHistory` 撤销或重做编辑批次，不会撤单。

`node:exportCanvas` 直接合成 PNG，不消耗模型额度。要生成新作品，先 `node:getConfig`，按需 `node:setConfig`，确认后调用 `node:generateImage`。按 runId 对照 `node:getCanvasState` 的 generation 和下游结果。`node:stopCanvasGeneration` 只针对这次运行。不要把运行 ID 当作供应商任务 ID。

## 功能

- 笔刷、橡皮擦、柔边/硬边、笔刷大小与前景色。
- 矩形和文字框与全局提示词一起提交。MOSS 直接接收画布坐标、对象或角色标记、文字内容与颜色。
- Qwen 使用合成布局图和实际引用的原图，可通过「图片1」等标签引用连线图片，也可将图片摆入布局。
- 每次生成一张完整图片。可以查看生成结果，或返回原布局继续修改。
- 文字工具支持换行和字体样式。Qwen 通过布局指令生成文字。
- 多图层：新建、删除、切换。
- 撤销 / 重做 / 适应窗口，滚轮缩放。
- 生成完成后自动输出 PNG，可用连线将图片交给下游节点。

## 使用方法

1. 在设置里配置 ComfyUI 地址及工作流目录，然后在自由画布里选择图片工作流。
2. 用 MOSS 可以在空白画布上规划布局。用 Qwen 或 Ming 改图时，可上传、连入或绘制底图。
3. 填写全局提示词及各区域的内容，点击「生成完整结果」。
