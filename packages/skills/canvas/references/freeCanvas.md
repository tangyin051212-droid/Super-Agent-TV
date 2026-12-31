# 自由画布精细控制

**先区分两个坐标系。** 工作区无限画布用 `moveNodes` 排列节点。内部构图选 `remote-freeCanvasNode`，用 `getNodeTools` 核实当前插件后通过 `nodeTools` 调用下列函数。缺少函数时核对插件版本与启用状态；旧节点只提供底图和信息接口，不要直接改 JSON。无需弹出编辑器即可后台操作。

1. `node:getCanvasState` 内层传 `{}`。读取 `revision`、尺寸、`sourceKey/baseKey`、`references`、`layers`、`regions`、`texts`、`prompt`、`view`、`history` 和 `generation`。位置单位为原图像素，左上角 (0,0)，与界面缩放无关。先按已有对象 ID 补改，不重复添加。图片引用写实际标签 `图片N`，不是普通节点的 `{{ref N}}`。编号可能不连续，只有全局或区域提示词提到的额外引用才会送入模型。
2. `node:editCanvas` 传 `expectedRevision` 与 `operations`，每次 1–64 项，按顺序提交。成功后保存新 revision 和 `created` 中的 ID。坐标超界、版本过期、对象被删或正在人工编辑时重新读状态，不盲目覆盖。下方仅展示节点函数内层参数，适用于足够大的空白画布；不要照搬示例到用户已有作品。

```json
{
  "expectedRevision": "<最新revision>",
  "operations": [
    {"op":"prompt","prompt":"清晨的山谷，远景薄雾，留出标题空间"},
    {"op":"addRegion","x":80,"y":180,"width":420,"height":500,"prompt":"石桥从前景延伸到湖心"},
    {"op":"addText","x":640,"y":80,"width":500,"height":110,"text":"山间来信","style":{"fontSize":68,"bold":true,"align":"center","color":"#245056"}},
    {"op":"addLayer","name":"引导线"},
    {"op":"stroke","tool":"brush","points":[{"x":100,"y":510},{"x":400,"y":320}],"brushSize":12,"softBrush":true,"color":"#508488"}
  ]
}
```

| 操作 | 参数与约束 |
| --- | --- |
| `resize` / `reset` | `width,height`。resize 缩放现有图层与布局，字号单独调整。reset 仅在明确要求清空时用 `discard:true`。单边不超过 8192，单层不超过 16777216 像素，最多 32 层，总像素另有限制。 |
| `base` / `prompt` | `key` 取当前 sourceKey 或连入图片的 key，null 移除连线底图，保留绘制层。`prompt` 修改全局提示词。 |
| `addLayer` / `updateLayer` / `selectLayer` / `deleteLayer` | 新增可传工作区图片 `path`，省略即透明层。按 `id` 改 `name,x,y,width,height,rotation,opacity,hidden,locked,index`；角度绕图层中心，透明度 0–1；顺序从底部 0 开始，背景层不可重排或删除。 |
| `groupLayers` / `ungroupLayers` / `mergeLayers` | `groupLayers` 传非背景图层 `ids`（至少 2 个）与可选 `name` 编组，保持相邻与相对叠放次序；`ungroupLayers` 传 `groupIds` 取消编组；`mergeLayers` 传 `ids`（至少 2 个、未锁定图层）按从底到顶顺序合并进最底层目标图层并继承其分组。 |
| `addRegion` / `updateRegion` / `deleteRegion` | 添加给 `x,y,width,height,prompt`；MOSS 布局可设 `character:true`。修改或删除用 `id`。空提示词的选框可用于编辑，但发起生成前要填好。 |
| `addText` / `updateText` / `deleteText` | 坐标尺寸、`text`、`autoWidth` 和 `style`。按 `id` 局部更新。样式支持 `fontSize,fontFamily,lineHeight,letterSpacing,align,color,bold`。颜色为 #RRGGBB，行距为倍数。 |
| `stroke` / `fill` / `erase` | 只作用于可绘制的活动层或指定 `layerId`。笔迹 `tool` 为 brush 或 eraser，`points` 每条 1–2048 点，每批至多 8192 点，`brushSize` 1–200。填充和擦除传已有 `regionId`，填充另传 `color`。变换后要绘制请另建透明层。 |

3. `node:setCanvasView` 可设 `visible`、`tool`（move/pan/brush/eraser/select/text）、`regionId`、`textId`、`brushSize`、`color`、`softBrush`、`zoom`（0.1–4）、`offset:{x,y}` 或 `fit:true`。用 `resultNodeId` 看下游图片，传 null 回布局。`node:canvasHistory` 传最新 `expectedRevision` 和 `action:undo` 或 `redo`，最多 20 批；人工更改、重载会清空批次历史。不能撤回已提交生成。
4. **只要构图**：`node:exportCanvas` 传最新 `expectedRevision`，本地合成 PNG，默认 `includeText:true,annotate:false`，不启动模型。按返回的 `path` 和结果节点 ID 核对。区域提示词不会凭空变成画面。只要预览编辑器就用 `setCanvasView`，不导出。
5. **获准生成**：先 `node:getConfig` 按构图查实时 `models`，再 `node:setConfig` 传最新 `expectedRevision,providerId,modelId` 与需要的 `ratio,size,mjStyle`。`canvas` 跟随构图，`auto` 由平台决定。MJ 仅限无底图、笔迹、布局与引用且支持双采的 ComfyUI 模型。检查 `current`、`canGenerate` 和 `problem`，确认费用与范围后才用 `node:generateImage` 传该 `expectedRevision,providerId,modelId`。每次生成整张图。
6. 用 `node:getCanvasState` 对照 `generation.id` 是否匹配启动返回的 `runId`。核对 `status`、`error`、`path`、`nodeId` 和 `downstreamResults`。停止用 `node:stopCanvasGeneration` 传 `runId`。此 ID 只代表当前编辑器运行，不是后台 `taskId`。媒体通道可另查 `node:getGenerationStatus`；本地 ComfyUI 区域生成查编辑器状态，重载后按实际下游文件核查，不能据旧预览判断成功或自动重发。
