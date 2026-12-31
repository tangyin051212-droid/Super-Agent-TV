# 自由画布精细控制（内部图片构图）

**先区分两个坐标系与两个“自由画布”。**
- **外层无限画布**（排列节点与连线）：用 `moveNodes`、`resizeNodes`、`alignNodes`、`arrangeCanvas`、`groupNodes`/`ungroupNodes`、`setCanvasViewport`、`connectNodes`/`updateEdges` 操作节点本身，详见画布操作手册。
- **内层 `remote-freeCanvasNode`**（一张图内部的图层、底图、选区、文字、笔迹与局部生成）：用本文件的节点函数，通过 `nodeTools` 或 `batchNodeTools` 调用。缺少函数时核对插件版本与启用状态；不要直接改画布 JSON。无需弹出编辑器即可后台读写与本地合成。

## 1. 读取状态 `node:getCanvasState`

内层参数 `{}`。返回关键字段：
- `revision`（UUID）：每次提交编辑/配置/历史操作后更新，作为下一次写操作的 `expectedRevision`。
- `width`、`height`：原图像素尺寸；所有坐标单位为原图像素，左上角 `(0,0)`，与界面缩放和平移无关。
- `sourceKey`、`baseKey`、`hasBase`：`sourceKey` 为连入底图源标识，`baseKey` 为当前选用的底图 `key`；`references` 为已连入图片引用（含 `key`、`label` 如 `图片N`），`requestedReferences` 为本次提示词实际引用的图片标签，`downstreamResults` 为下游结果。
- `layers`：从底到顶排列（`index` 0 为背景层）。每项含 `id`、`name`、`x/y/width/height/rotation/opacity/hidden/locked`、`regionId`、`groupId/groupName`、`editable`、`active`。只有 `editable === true`（未锁定、未隐藏、无位移/尺寸变换与旋转）的图层才能直接 `stroke`/`fill`/`erase`。
- `regions`（选框/区域提示词）、`texts`（文字框及 `style`）、`prompt`（全局提示词）、`view`、`history`、`generation`（含 `id`、`status`、`progress`、`error`、`path` 等）、`busy`、`problem`。

先按已有对象 ID 修改，不要重复添加同名对象。图片引用写实际标签 `图片N`，不是普通图片节点的 `{{ref N}}`；标签编号可能不连续，只有全局或区域提示词提到的额外引用才会送入模型。

## 2. 批量像素编辑 `node:editCanvas`

传 `expectedRevision` 与 `operations`（1–64 项，按数组顺序应用）。成功返回 `created`（`{ op, id }[]`，含新建图层/选框/文字及 `groupLayers` 生成的新 `groupId`）、最新 `revision`、`width`、`height`。
- 版本过期、坐标越界、对象不存在或正在人工编辑时失败：重新 `node:getCanvasState` 后基于最新 `revision` 重算，不盲目覆盖，不把整批原样重放。
- **批次级限制**：`resize` 和 `reset` 合计每批最多 1 次；`reset` 若存在必须是 `operations` 的第 1 项。下方示例内层参数仅适用于足够大的空白画布，不要照搬覆盖用户已有作品：

```json
{
  "expectedRevision": "<最新revision>",
  "operations": [
    { "op": "prompt", "prompt": "清晨的山谷，远景薄雾，留出标题空间" },
    { "op": "addRegion", "x": 80, "y": 180, "width": 420, "height": 500, "prompt": "石桥从前景延伸到湖心" },
    { "op": "addText", "x": 640, "y": 80, "width": 500, "height": 110, "text": "山间来信", "style": { "fontSize": 68, "bold": true, "align": "center", "color": "#245056" } },
    { "op": "addLayer", "name": "引导线" },
    { "op": "stroke", "tool": "brush", "points": [{ "x": 100, "y": 510 }, { "x": 400, "y": 320 }], "brushSize": 12, "softBrush": true, "color": "#508488" }
  ]
}
```

### operations 完整操作表

| op | 参数与约束（严格对象校验，多传未声明字段会失败） |
| --- | --- |
| `resize` | `width,height`（整数 1–8192，且单层 ≤16,777,216 像素、总像素含底图受限）。等比缩放图层像素、位置尺寸与选框/文字框；字号不自动缩放。任一图层 `locked:true` 时拒绝缩放，须先解锁。 |
| `reset` | `width,height,discard:true`（`discard` 必须为 `true`）。清空图层/底图/选框/文字与提示词重建单个锁定背景图层，**仅限用户明确要求清空重建时使用**；必须是本批首个操作。 |
| `base` | `key`（工作区相对路径或 null）：`key` 必须等于当前 `sourceKey` 或 `references` 中某项的 `key`；设为 `null` 移除连线底图，保留绘制层与布局。 |
| `prompt` | `prompt`（≤20000 字符）：修改全局提示词。 |
| `addLayer` | `name`（必填 1–120 字符）、可选 `path`（工作区图片相对路径，省略创建透明层）、`x,y,width,height,rotation,opacity,hidden,locked`。给出 `width,height` 时图片精确贴合该框，省略框时等比居中；位置 `x,y` 允许 `-8192`–`8192`，宽高 ≤8192。新层追加到最上方并成为活动层，`created` 返回其 `id`。 |
| `updateLayer` | `id` 必填；可选 `name,x,y,width,height,rotation,opacity,hidden,locked,index,groupId,groupName,regionId`。角度绕图层中心旋转（-360–360），`opacity` 0–1；`index` 从底部 0 开始调整顺序（背景层 0 固定不可移动，其他层 `index` 必须在 1 到 `layers.length-1` 之间）。**锁定图层（`locked:true`）修改任何属性时须同时传 `locked:false` 解锁**，否则报错。设 `hidden`/`locked` 会同步到关联选框。 |
| `selectLayer` | `id`：将该图层设为活动层（影响后续未指定 `layerId` 的笔迹绘制）。 |
| `deleteLayer` | `id`：删除非背景且未锁定的图层；若该层关联 `regionId`，对应选框一并删除。 |
| `groupLayers` | `ids`（至少 2 个非背景图层 `id`，最多 32）、可选 `name`（≤120 字符）：将这些图层归入同一编组并调整为相邻连续叠放、保持相对次序，返回的新 `groupId` 位于 `created` 中。 |
| `ungroupLayers` | `groupIds`（1–32 个编组 ID）：取消这些编组的 `groupId/groupName` 标记，图层本身与顺序保留。 |
| `mergeLayers` | `ids`（至少 2 个未锁定图层 `id`，最多 32）：按从底到顶顺序合并像素进最底层的目标图层并保留目标图层 ID；合并后目标层位移/旋转归零、尺寸恢复整幅画布、`opacity` 重置为 1，其余参与图层移除，随关联图层消失的选框也会清理（谨慎用于仍需独立选框的构图）。 |
| `addRegion` | `x,y,width,height`（左上角在原画布内且右下角不超出画布边界）、`prompt`（默认 `""`）、可选 `character`（MOSS 人物布局标记）、`hidden`、`locked`。`created` 返回选框 `id`，并自动关联一个同名规则的新图层。 |
| `updateRegion` | `id` 必填；可选 `x,y,width,height,prompt,character,hidden,locked`（局部更新）。若选框或其关联图层已锁定，`x/y/width/height/prompt` 修改会被拒绝，须先传 `locked:false`；`hidden`/`locked` 同步到关联图层。坐标变更后仍须在画布边界内。 |
| `deleteRegion` | `id`：删除选框及其关联的非背景图层。 |
| `addText` | `x,y,width,height`（不超出画布边界）、`text`（非空 ≤20000 字符）、可选 `autoWidth`（默认 `false`）、`style`（部分样式对象）。`created` 返回文字框 `id`。 |
| `updateText` | `id` 必填；可选 `x,y,width,height,text,autoWidth,style`（`style` 与原有样式浅合并，不必每次传全量样式）。 |
| `deleteText` | `id`：删除指定文字框。 |
| `stroke` | `tool`（`"brush"` 或 `"eraser"`）、`points`（`{x,y}` 数组，每条 1–2048 点，所有点不越出画布宽高，**整批所有 stroke 合计 ≤8192 点**）；可选 `layerId`（省略作用于当前活动层）、`brushSize`（整数 1–200）、`softBrush`（柔边阴影）、`color`（`#RRGGBB`）。目标图层必须 `editable:true`，否则报错“不能在锁定、隐藏或变换后的图层绘制，请另建绘制层”。全同一点的笔迹绘制为圆点。 |
| `fill` | `regionId`（已存在选框 ID）、`color`（`#RRGGBB`），可选 `layerId`：向目标层在该选框矩形区域填充颜色；目标层同样须 `editable:true`。 |
| `erase` | `regionId`、可选 `layerId`：擦除目标层该选框区域（普通透明层 `clearRect` 变透明；有底图时的背景层涂白）。目标层须 `editable:true`。 |

### 文字 `style` 字段
`fontSize`（整数或小数 6–400，或为 0 表示跟随默认）、`fontFamily`（≤256 字符）、`lineHeight`（0.6–4 倍数，或为 0）、`letterSpacing`（-50 至 200 像素）、`align`（`""`、`left`、`center`、`right`）、`color`（`#RRGGBB` 或 `""`）、`bold`（布尔）。新增文字时省略的样式项取编辑器默认样式；更新文字时只传需要改的键。

## 3. 视口、工具与历史

- `node:setCanvasView`：`visible`（开关编辑器弹窗，**后台构图无需设 true**）、`tool`（`move`/`pan`/`brush`/`eraser`/`select`/`text`）、`regionId`、`textId`、`brushSize`（1–200）、`color`、`softBrush`、`zoom`（0.1–4，注意这是编辑器内部缩放，外层画布 `setCanvasViewport` 的 zoom 范围是 0.2–8）、`offset:{x,y}`（屏幕像素，-32768 至 32768）或 `fit:true`。`resultNodeId` 预览指定下游结果节点（须存在于 `downstreamResults`），传 `null` 返回布局视图。不触发生成。
- `node:canvasHistory`：传最新 `expectedRevision` 和 `action`（`undo` 或 `redo`），按批次撤销/重做（最多 20 批）。人工在编辑器改动、重载会清空批次历史；**不能撤销已提交生成或已导出的文件**。

## 4. 本地合成导出（不调用模型、零费用）

`node:exportCanvas` 传最新 `expectedRevision`，可选 `includeText`（默认 `true`）、`annotate`（默认 `false`；`true` 额外绘制选框编号与边框，供标注沟通用）。在本地合成 PNG 并应用为连线/结果输出，返回 `path`（工作区相对路径）、`width`、`height`、`mimeType`（`image/png`）。
- **只要拼图/排版/文字合成结果时一律优先用 `exportCanvas`，不要调生成模型**。
- 区域里的 `prompt` 只是给 AI 的局部生成提示，不会凭空出现在 `exportCanvas` 合成的图里。

## 5. 获准后发起 AI 生成

1. 先 `node:getConfig`（内层 `{}`）按当前真实底图、选框、文字与 `图片N` 引用获取兼容 `models`（每项含 `providerId/modelId/label/kind/ratios/sizes/supportsMjStyle` 及 `variant` 或 `composeImage`）、`mjStyleAvailable`、`current`、`canGenerate`、`problem` 和 `referenceLabels`。
2. 再 `node:setConfig` 传最新 `expectedRevision`、成对 `providerId,modelId` 及需要的 `ratio`（支持 `"canvas"` 跟随构图尺寸或模型 `ratios` 中的值）、`size`、`mjStyle`。`mjStyle:true` 仅限支持双采的 ComfyUI 模型且当前构图无底图、无笔迹/布局、无图片引用。
3. 核对 `node:getConfig` 返回的 `current` 与 `canGenerate:true`、`problem` 为空，向用户说明模型、规格、引用和费用并取得授权后，调用 `node:generateImage` 传 `{ expectedRevision, providerId, modelId }`（`providerId/modelId` 必须与当前 `config.current` 完全一致）。立即返回 `{ status: "generating", runId }`。每次生成整张图。
4. 用 `node:getCanvasState` 核对 `generation.id` 是否等于启动返回的 `runId`，查看 `generation.status/error/path/progress` 与 `downstreamResults`。停止用 `node:stopCanvasGeneration` 传 `{ runId }`（必须是当前运行中的 UUID；进入保存阶段后不可停）。`runId` 只代表编辑器本次运行，不是媒体后台 `taskId`；云端媒体通道可另用 `node:getGenerationStatus` 或 `appOperation` `getMediaTaskStatus` 核对，本地 ComfyUI 区域生成看 `getCanvasState.generation` 与实际落盘文件，重载后按文件核查，不能凭旧预览判断成功或自动重发。
