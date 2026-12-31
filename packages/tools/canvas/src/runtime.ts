import { z } from "zod";
export type { CanvasToolCall, CanvasInfo, CanvasContext } from "@super-agent-tv/tools-scaffold/runtime";

const additionalNodeToolNames = z.array(z.string().regex(/^[a-z][a-zA-Z0-9]{0,63}$/, "名称需以小写字母开头，只能包含字母和数字，最多 64 个字符")).max(100, "每类最多追加 100 个工具名称").default([]);
export const nodeToolPermissionsSchema = z.strictObject({
  allowImage: z.boolean().default(true),
  allowVideo: z.boolean().default(true),
  allowAudio: z.boolean().default(true),
  imageToolNames: additionalNodeToolNames,
  videoToolNames: additionalNodeToolNames,
  audioToolNames: additionalNodeToolNames,
});
export type NodeToolPermissions = z.output<typeof nodeToolPermissionsSchema>;

export function isNodeToolAllowed(name: string, permissions: NodeToolPermissions) {
  const toolName = name.startsWith("node:") ? name.slice(5) : name;
  return (permissions.allowImage || (toolName !== "generateImage" && !permissions.imageToolNames.includes(toolName)))
    && (permissions.allowVideo || (toolName !== "generateVideo" && !permissions.videoToolNames.includes(toolName)))
    && (permissions.allowAudio || (toolName !== "generateAudio" && !permissions.audioToolNames.includes(toolName)));
}

const nodeId = z.string().min(1).max(256);
const position = z.strictObject({ x: z.number().finite(), y: z.number().finite() });
const canvasId = nodeId.optional().describe("目标画布的工作区相对路径，例如画布1.json。指定后操作该画布，不切换界面；省略时使用本轮绑定的画布。");
const cursor = z.string().min(1).max(4096).optional()
  .describe("首次查询请省略 cursor。续页时保持其他参数不变，将上一次返回的 nextCursor 原样传入 cursor。");
const nodeIds = z.array(nodeId).min(1).max(20);
const nodeToolName = z.templateLiteral(["node:", z.string().regex(/^[a-z][a-zA-Z0-9]{0,63}$/)]);
const nodeToolArgs = z.record(z.string(), z.json());
const nodeSize = z.strictObject({
  width: z.number().finite().min(80).max(8192).describe("节点宽度（画布像素，80–8192）"),
  height: z.number().finite().min(80).max(8192).describe("节点高度（画布像素，80–8192）"),
});
const spacing = z.number().min(16).max(640).optional()
  .describe("节点间距（画布坐标）。省略时按节点实际尺寸自动计算；同一数值同时用于同层间距和层间间距。");

export const canvasSchemas = {
  getCanvas: z.strictObject({
    canvasId,
    include: z.array(z.enum(["canvases", "nodeTypes"])).max(2).optional(),
    cursor,
    limit: z.number().int().min(1).max(100).default(30),
  }),
  findCanvasNodes: z.strictObject({
    canvasId,
    query: z.string().max(200).optional(),
    types: z.array(nodeId).max(20).optional(),
    selectedOnly: z.boolean().optional(),
    cursor,
    limit: z.number().int().min(1).max(100).default(30),
  }),
  getCanvasNodes: z.strictObject({
    canvasId,
    nodeIds: nodeIds.refine(value => new Set(value).size === value.length, "nodeIds 不能重复，请先去重"),
    fields: z.array(z.enum(["label", "type", "position", "size", "parent", "ports", "data", "outputs"])).max(8).default(["label", "type", "position"]),
    dataKeys: z.array(nodeId).min(1).max(20).optional(),
    path: z.array(z.string().max(256)).min(1).max(64)
      .refine(value => ["label", "type", "position", "size", "parent", "ports", "data", "outputs"].includes(value[0]!), "path 必须从节点投影字段开始")
      .refine(value => new TextEncoder().encode(JSON.stringify(value)).byteLength <= 2048, "path 的 JSON UTF-8 长度不能超过 2048 字节").optional(),
    valueOffset: z.number().int().min(0).default(0),
    valueLimit: z.number().int().min(1).max(100).default(30),
    textOffset: z.number().int().min(0).default(0),
    textLimit: z.number().int().min(1).max(4000).default(1000),
    cursor,
  }).refine(value => Boolean(value.path) || (value.textOffset === 0 && value.valueOffset === 0), "textOffset 或 valueOffset 大于 0 时必须提供 path"),
  getCanvasEdges: z.strictObject({
    canvasId,
    nodeIds: nodeIds.optional(),
    direction: z.enum(["incoming", "outgoing", "both"]).default("both"),
    cursor,
    limit: z.number().int().min(1).max(200).default(100),
  }),
  getNodeTools: z.strictObject({
    canvasId,
    nodeIds: nodeIds.refine(value => new Set(value).size === value.length, "nodeIds 不能重复，请先去重"),
    names: z.array(nodeId).min(1).max(20).optional(),
    cursor,
    limit: z.number().int().min(1).max(50).default(20),
  }),
  addCanvas: z.strictObject({ name: z.string().trim().min(1).max(120).optional() }),
  switchCanvas: z.strictObject({ canvasId: z.string().min(1).max(256) }),
  renameCanvas: z.strictObject({ canvasId, name: z.string().trim().min(1).max(120) }),
  addNode: z.strictObject({ canvasId, type: z.string().min(1), position, label: z.string().trim().min(1).max(200).optional(), size: nodeSize.optional() }),
  addNodes: z.strictObject({
    canvasId,
    nodes: z.array(z.strictObject({
      type: z.string().min(1),
      position,
      label: z.string().trim().min(1).max(200).optional(),
      size: nodeSize.optional(),
    })).min(1).max(64),
  }),
  deleteNodes: z.strictObject({ canvasId, nodeIds: z.array(nodeId).min(1).max(64) }),
  moveNodes: z.strictObject({ canvasId, moves: z.array(z.strictObject({ nodeId, position })).min(1).max(64) }),
  resizeNodes: z.strictObject({
    canvasId,
    resizes: z.array(z.strictObject({ nodeId, width: nodeSize.shape.width, height: nodeSize.shape.height })).min(1).max(64),
  }),
  renameNodes: z.strictObject({ canvasId, renames: z.array(z.strictObject({ nodeId, label: z.string().trim().min(1).max(200) })).min(1).max(64) }),
  connectNodes: z.strictObject({
    canvasId,
    connections: z.array(z.strictObject({ source: nodeId, sourceHandle: z.string().min(1), target: nodeId, targetHandle: z.string().min(1), label: z.string().trim().min(1).max(200).optional() })).min(1).max(64),
  }),
  deleteEdges: z.strictObject({ canvasId, edgeIds: z.array(z.string().min(1).max(256)).min(1).max(64) }),
  updateEdges: z.strictObject({
    canvasId,
    updates: z.array(z.strictObject({
      edgeId: z.string().min(1).max(256),
      label: z.string().max(200).nullable().optional().describe("连线文字标签；传 null 或空字符串清除标签"),
      animated: z.boolean().optional().describe("是否显示流动动画"),
      hidden: z.boolean().optional().describe("是否隐藏连线（不删除连线）"),
    })).min(1).max(64),
  }),
  selectNodes: z.strictObject({ canvasId, nodeIds: z.array(nodeId) }),
  setCanvasViewport: z.strictObject({
    canvasId,
    x: z.number().finite().min(-1_000_000).max(1_000_000).optional().describe("视口左上角在画布坐标系中的偏移"),
    y: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
    zoom: z.number().finite().min(0.2).max(8).optional(),
    fit: z.boolean().default(false).describe("true 时按 nodeIds（省略则全图）自动缩放适配视口，此时可忽略 x/y/zoom"),
    nodeIds: z.array(nodeId).min(1).max(200).optional().describe("fit:true 时指定聚焦的节点 ID"),
    padding: z.number().min(0).max(0.8).default(0.2).describe("fit:true 时的边距比例（0–0.8）"),
  }).refine(value => value.fit || value.x !== undefined || value.y !== undefined || value.zoom !== undefined, "请提供 x、y、zoom 中至少一项，或传 fit:true"),
  alignNodes: z.strictObject({
    canvasId,
    nodeIds: z.array(nodeId).min(2).max(200).describe("参与对齐/排列的节点（若含父子关系会自动归到所选顶层节点）"),
    mode: z.enum(["left", "centerX", "right", "top", "centerY", "bottom", "distributeX", "distributeY", "row", "column", "grid"])
      .describe("left/centerX/right 左/水平居中/右对齐，top/centerY/bottom 顶/垂直居中/底对齐，distributeX/distributeY 水平/垂直等距分布，row/column/grid 横向/纵向/宫格排列"),
    spacing: z.number().min(16).max(640).optional().describe("row/column/grid 模式下的间距（默认 80）"),
  }),
  groupNodes: z.strictObject({
    canvasId,
    nodeIds: z.array(nodeId).min(1).max(200).describe("要放入分组的节点 ID"),
    label: z.string().trim().min(1).max(200).optional().describe("分组名称（默认“分组”）"),
    color: z.string().regex(/^#[\da-f]{6}$/i).optional().describe("分组主题色 #RRGGBB"),
    opacity: z.number().min(0).max(1).optional().describe("分组背景不透明度（0–1，默认 0.25）"),
  }),
  ungroupNodes: z.strictObject({
    canvasId,
    groupIds: z.array(nodeId).min(1).max(64).describe("要解散的 canvasGroup 分组节点 ID（子节点保留在原位置附近，不被删除）"),
  }),
  duplicateNodes: z.strictObject({
    canvasId,
    nodeIds: z.array(nodeId).min(1).max(64).describe("要克隆的节点 ID（自动包含其子节点）"),
    offset: position.optional().describe("副本相对原顶层节点的偏移坐标（默认 {x:40,y:40}）"),
    withEdges: z.boolean().default(true).describe("是否同时复制副本之间及指向副本的原有连线（默认 true）"),
  }),
  arrangeCanvas: z.strictObject({
    canvasId,
    nodeIds: z.array(nodeId).min(1).max(200).optional()
      .describe("只整理这些顶层节点及其连线；省略时整理整幅画布。子节点始终跟随父节点，不接受作为排列单元。"),
    direction: z.enum(["LR", "TB"]).default("LR").describe("LR 从左到右排列流程，TB 从上到下排列流程。"),
    spacing,
    fit: z.boolean().default(true).describe("整理后是否自动适应视图；仅整理局部节点时建议保持 true 以便确认结果。"),
  }),
  fitCanvas: z.strictObject({ canvasId, nodeIds: z.array(nodeId).optional() }),
  nodeTools: z.strictObject({ canvasId, nodeId, name: nodeToolName, args: nodeToolArgs }),
  batchNodeTools: z.strictObject({
    canvasId,
    calls: z.array(z.strictObject({ nodeId, name: nodeToolName, args: nodeToolArgs })).min(1).max(64),
    stopOnError: z.boolean().default(true)
      .describe("true 时任一调用失败即停止派发新调用并在错误详情中返回已完成/失败清单；false 时继续执行其余调用并返回逐项结果或错误。"),
    concurrency: z.number().int().min(1).max(16).default(1)
      .describe("跨节点并行执行上限（1–16，默认 1 完全按数组顺序串行）。concurrency>1 时不同 nodeId 并行执行，同一 nodeId 的多次调用仍严格按传入顺序串行。"),
  }),
};

export type CanvasOperationName = keyof typeof canvasSchemas;
export type CanvasRequest = {
  [Name in CanvasOperationName]: { name: Name; args: z.output<(typeof canvasSchemas)[Name]> };
}[CanvasOperationName];

export const canvasOperations = [
  { name: "getCanvas", label: "画布概览", description: "读取目标画布的 ID、节点数、连线数、选中数量和视口，不返回全部节点、连线或函数。include 按需选择 canvases（画布列表）或 nodeTypes（availableNodeTypes），二者共用 cursor/limit 分页。已知节点 ID 时可直接读取节点。所有读取工具每次最多 64 KiB，返回 hasMore/nextCursor；继续分页须保留原参数，仅替换 cursor。cursor 失效时重新查询。canvasId 可选，指定后读取该画布而不切换界面；省略时使用本轮绑定的画布。不要直接修改画布 JSON。", parameters: canvasSchemas.getCanvas },
  { name: "findCanvasNodes", label: "查找画布节点", description: "按 query（节点 ID 或完整名称）、types 和 selectedOnly 筛选节点，省略筛选时分页列举；返回 nodes 简要信息，其中名称预览最多 512 字符，不返回正文和函数定义。limit 默认 30、最多 100，每次最多扫描 2000 个节点。totalNodes 是画布节点总数而非命中数；selectedOnly 按各页读取时的选择状态筛选，并非冻结快照。即使 nodes 为空，hasMore 为 true 仍须使用 nextCursor 继续扫描。处理全部节点时逐批完成并保留摘要和游标，避免将各页详情不断堆进上下文。", parameters: canvasSchemas.findCanvasNodes },
  { name: "getCanvasNodes", label: "读取节点详情", description: "按已知且不重复的 nodeIds 读取最多 20 个节点，fields 默认 label/type/position，另可选 size（尺寸宽高）、parent（父分组 ID）、ports、data、outputs。dataKeys 仅选择 data 的自身属性。path 可读取投影字段下的嵌套值，如 ['data','promptModel']，仅访问自身属性，ports 对应 data.handles。path 返回 value，数组/对象按 valueOffset/valueLimit 分页（默认 30、最多 100），字符串按 textOffset/textLimit 分段（默认 1000、最多 4000 字符）。textOffset 或 valueOffset 大于 0 时必须提供 path。检查每节点 truncated 的路径、total、nextOffset，沿该路径继续读取，不能把截断当完整。已有文本文件路径应交给文件读取工具。响应受 64 KiB 限制，hasMore 时保留参数用 nextCursor 继续。", parameters: canvasSchemas.getCanvasNodes },
  { name: "getCanvasEdges", label: "读取画布连线", description: "分页读取 nodeIds 相关的局部连线；direction 为 incoming/outgoing/both，默认 both。省略 nodeIds 时分页遍历全图连线，limit 默认 100、最多 200，每次最多扫描 2000 条边。totalEdges 是画布连线总数而非命中数。返回 edges 与分页信息，空 edges 但 hasMore 为 true 时继续 nextCursor。查询上游时逐层限制范围，不一次展开整张图。", parameters: canvasSchemas.getCanvasEdges },
  { name: "getNodeTools", label: "查询节点函数", description: "按最多 20 个不重复的 nodeIds 查询实际注册的函数；names 可筛选完整 node:函数名，limit 默认 20、最多 50。返回 nodeTools，每项含 nodeId/name/description/parameters；函数 schema 保持完整，单项过大时明确报错。根据查询到的 schema 构造参数再调用 nodeTools，不猜测函数名或参数。hasMore 时用 nextCursor 继续。", parameters: canvasSchemas.getNodeTools },
  { name: "addCanvas", label: "新增画布", description: "在当前工作区创建空白画布 JSON 并切换到新画布。name 可选且不含 .json 扩展名；省略时自动使用未占用的画布N，同名文件不会被覆盖。返回新画布状态，本轮后续调用可继续新增节点。", parameters: canvasSchemas.addCanvas },
  { name: "switchCanvas", label: "切换画布", description: "先从 getCanvas({include:['canvases']}) 分页获取 canvasId，再切换激活画布。等待当前修改保存，返回新画布概览，本轮后续操作继续作用于新画布。", parameters: canvasSchemas.switchCanvas },
  { name: "renameCanvas", label: "重命名画布", description: "重命名当前工作区画布，同时修改对应 JSON 文件名。省略 canvasId 时重命名本轮绑定的画布；指定后重命名目标画布而不切换显示。name 不含 .json 扩展名，不会覆盖已有文件，返回重命名后的画布概览。", parameters: canvasSchemas.renameCanvas },
  { name: "addNode", label: "新增节点", description: "在目标画布的画布坐标 position 新增单个节点，type 必须来自 getCanvas({include:['nodeTypes']}) 的 availableNodeTypes；可用 size:{width,height} 指定初始尺寸（默认 440×272）。返回新增节点信息；节点函数通过 getNodeTools 按需查询。需要一次新增多个节点时改用 addNodes。", parameters: canvasSchemas.addNode },
  { name: "addNodes", label: "批量新增节点", description: "一次在目标画布新增 1–64 个节点，nodes 每项含 type、position 和可选 label、size:{width,height}，type 必须来自 getCanvas({include:['nodeTypes']}) 的 availableNodeTypes。任一项校验失败则整体不执行，不会留下半批节点。返回 nodes 和 addedCount。新节点 ID 位于 nodes[].node.id。后续可用 connectNodes 连线、batchNodeTools 批量配置参数、arrangeCanvas 自动布局。搭建流程时优先用本工具一次建全图，不要逐个调用 addNode。", parameters: canvasSchemas.addNodes },
  { name: "deleteNodes", label: "删除节点", description: "从目标画布批量删除指定 nodeIds 的节点及其连接边；同一批次内的父子节点可以一起删除，任一节点校验失败则整体不执行。返回 removedEdgeCount、最多 100 项 removedEdgeIds 及 truncated；截断只影响删除回执，不代表仅删除了部分连线。", parameters: canvasSchemas.deleteNodes },
  { name: "moveNodes", label: "移动节点", description: "将目标画布指定节点批量移动到各自的画布坐标 position，一次可传入多个节点，任一项校验失败则整体不执行。", parameters: canvasSchemas.moveNodes },
  { name: "resizeNodes", label: "批量调整节点尺寸", description: "按各自指定的 width、height（80–8192 画布像素）批量调整 1–64 个节点的显示尺寸，整体校验通过后再提交。返回 nodes 节点信息（含最新 position）。需要查看精确坐标时建议 fields 加 size。", parameters: canvasSchemas.resizeNodes },
  { name: "renameNodes", label: "重命名节点", description: "批量修改目标画布指定节点的显示名称，一次可传入多个节点，任一项校验失败则整体不执行。", parameters: canvasSchemas.renameNodes },
  { name: "connectNodes", label: "连接节点", description: "批量连接目标画布的输出端口 sourceHandle 和输入端口 targetHandle，一次可传入 1–64 组连接，可选 label 设置连线标签。先用 getCanvasNodes 的 ports 字段确认目标节点与端口；沿用画布和节点的连接校验，任一项校验失败则整体不执行。", parameters: canvasSchemas.connectNodes },
  { name: "deleteEdges", label: "删除连线", description: "从目标画布批量删除指定 edgeIds 的连线，任一项校验失败则整体不执行。", parameters: canvasSchemas.deleteEdges },
  { name: "updateEdges", label: "批量更新连线属性", description: "批量修改 1–64 条连线的 label（文字标签，null/空串清除）、animated（流动动画）和 hidden（隐藏不删除）。先整体校验再提交，返回更新后的 edges 列表。", parameters: canvasSchemas.updateEdges },
  { name: "selectNodes", label: "选择节点", description: "选择目标画布中指定 nodeIds 的节点；传空数组取消节点选择。", parameters: canvasSchemas.selectNodes },
  { name: "setCanvasViewport", label: "设置画布视口", description: "精细控制目标画布视口：传 x/y/zoom 设置精确平移缩放（zoom 0.2–8），或传 fit:true（可附 nodeIds 与 padding 0–0.8）聚焦指定节点。后台画布同样可设置并随画布保存，不切换界面。返回最新 viewport。", parameters: canvasSchemas.setCanvasViewport },
  { name: "alignNodes", label: "节点对齐与等距排列", description: "对 2–200 个节点按 mode 做精确对齐、等距分布或行/列/宫格排列：left/centerX/right、top/centerY/bottom、distributeX/distributeY、row/column/grid（后三者可用 spacing 16–640，默认 80）。保持父子分组关系并自动贴合分组边界，不改变内容与连线。", parameters: canvasSchemas.alignNodes },
  { name: "groupNodes", label: "创建节点分组", description: "把指定节点归入一个 canvasGroup 分组框（自动外扩留白并按原屏幕位置保持子节点相对位置），可设 label、color（#RRGGBB）和 opacity（0–1）。返回 groupId 与实际纳入的顶层子节点 ID。", parameters: canvasSchemas.groupNodes },
  { name: "ungroupNodes", label: "解散节点分组", description: "解散指定 canvasGroup 分组框并保留其中所有子节点（子节点提升到分组所在的父级并保持画布绝对位置），不删除业务节点。返回 removedGroupIds 和保留的 nodeIds。", parameters: canvasSchemas.ungroupNodes },
  { name: "duplicateNodes", label: "批量克隆节点", description: "克隆 1–64 个节点（含其子节点及节点已保存的配置/提示词，清除旧任务身份并重新分配 ID），按 offset（默认 x:40,y:40）偏移放置；withEdges:true 时同时复制副本之间与指向副本的连线。返回新节点列表与 idMap（旧 ID→新 ID）。", parameters: canvasSchemas.duplicateNodes },
  { name: "arrangeCanvas", label: "自动布局", description: "根据节点实际尺寸和连线自动排列节点，并适应视图。direction 为 LR（默认，从左到右）或 TB（从上到下）；spacing 可指定节点间距，省略时按节点实际尺寸自动计算。nodeIds 省略时整理整幅画布的顶层节点，指定时只整理这些顶层节点及其连线，其余节点保持原位；子节点始终跟随父节点，不作为独立排列单元。不修改内容、连线或选择，不触发生成。返回 arrangedCount、最多 100 项 arrangedNodeIds、truncated、direction、spacing 和 viewport；truncated 仅指 ID 回执缩略，不代表仅整理了部分节点。节点尺寸未就绪或存在不可移动节点时拒绝整理。批量新增或批量移动节点后应调用本工具收敛布局；只要精确坐标时使用 moveNodes，单纯查看使用 fitCanvas。", parameters: canvasSchemas.arrangeCanvas },
  { name: "fitCanvas", label: "适应画布", description: "调整目标画布视口以展示 nodeIds 指定的节点；省略 nodeIds 则展示全部节点。返回 fitted、viewport、nodeCount，传入 nodeIds 时另返回最多 100 项 nodeIds 和 truncated；截断只影响回执。", parameters: canvasSchemas.fitCanvas },
  { name: "nodeTools", label: "调用节点函数", description: "调用目标画布节点注册的 node:functionName。先通过 getNodeTools 读取该节点实际函数的完整 parameters，再按 schema 填写 args。新建节点可在同轮查询和调用；不要通过修改画布 JSON 代替节点函数。返回值由具体业务函数决定，五个画布读取工具的 64 KiB 限制不适用于此执行入口。对多个节点调用函数时改用 batchNodeTools（支持 concurrency 并行）。", parameters: canvasSchemas.nodeTools },
  { name: "batchNodeTools", label: "批量调用节点函数", description: "一次对 1–64 项调用目标节点注册的 node:functionName，calls 每项含 nodeId、name 和 args。先用 getNodeTools 读取 parameters 再填写，不猜测函数名或参数。默认 concurrency=1 按顺序串行；concurrency 1–16 时不同节点并行、同一节点仍按顺序串行，适合批量改提示词/参数或同时启动多个后台生成任务。stopOnError=true（默认）遇错停止派发并在报错信息中附 JSON 结果摘要（含已完成项，切勿整批盲目重放）；stopOnError=false 继续全部执行，返回 results（每项含 nodeId、name 及 result 或 error）、callCount、succeededCount、failedCount。", parameters: canvasSchemas.batchNodeTools },
] as const;
