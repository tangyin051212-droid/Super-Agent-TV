import { createToolConfig } from "@super-agent-tv/tools-scaffold";

await createToolConfig({
  name: "canvas",
  displayName: "画布操作",
  description: "新增、切换、重命名和自动整理画布，批量操作节点与连线，自动布局，并调用节点注册的函数。",
  author: "Super-Agent-TV",
  github: "https://github.com/tangyin051212-droid/Super-Agent-TV",
  prompt: `getCanvas 默认只读画布概览，按需用 include 查询画布列表或可用节点类型。findCanvasNodes 按名称、ID、类型或选择状态定位节点；已知 ID 时直接用 getCanvasNodes 读取必要字段，用 getCanvasEdges 查询局部连线，用 getNodeTools 查询目标节点函数。用户可能同时编辑画布，状态变化后重新查询，不把旧快照当作当前状态。
所有读取都有条数和体积上限，检查 hasMore/nextCursor 与截断信息；空列表但 hasMore 为 true 仍需继续扫描。继续分页时保留原查询参数，只替换 cursor，游标失效时重新查询。全图任务逐批完成，只保留进度摘要和游标，不将全部节点详情累积到上下文。
使用实际提供的画布操作工具修改画布，不直接写入画布 JSON 代替界面操作。通过 getCanvas({include:['canvases']}) 取得画布 ID，向读写工具传入 canvasId 可直接操作后台画布，不切换界面；省略时使用本轮绑定画布。新建或明确切换画布后，后续省略 canvasId 的操作针对返回的新画布。
节点业务参数和执行行为通过已注册的 nodeTools 操作；nodeId、node:functionName 和参数结构以 getNodeTools 返回值为准，args 根据用户任务填写，不能猜测未注册的函数或字段。
节点函数参数校验失败时尚未执行，按返回的 parameters 修正 args 后再调用，不原样重复提交；不同函数负责的参数须分别调用对应函数。
连线前核对输出端口、输入端口及类型兼容性；节点位置使用画布坐标，合理留出内容和连线空间。已有节点能够复用时不要重复创建。
搭建流程时用 addNodes 一次建全图（1–64 个节点，任一项校验失败则整体不执行，不会留下半批节点），再用 connectNodes 一次连完线，最后调用 arrangeCanvas 自动布局；不要逐个调用 addNode，也不要手工计算每个节点的坐标。
arrangeCanvas 根据节点实际尺寸和连线自动排列并适应视图：direction 为 LR（默认，从左到右）或 TB（从上到下）；spacing 可指定节点间距（16–640），省略时按节点实际尺寸自动计算；nodeIds 省略时整理整幅画布的顶层节点，指定时只整理这些顶层节点及其连线，其余节点保持原位，子节点始终跟随父节点；fit 控制是否自动适应视图。只要精确坐标时用 moveNodes，单纯查看用 fitCanvas。
addNodes、deleteNodes、moveNodes、renameNodes、connectNodes、deleteEdges 均一次接受多个目标，涉及多个节点或连线时合并为一次调用，不要逐个单独调用；任一目标校验失败则整体不生效，需按返回的错误修正后重新提交整批。
对一批节点执行函数时用 batchNodeTools（1–64 项，calls 每项含 nodeId、name、args），不要对每个节点重复调用 nodeTools；先通过 getNodeTools 读取目标节点实际函数的完整 parameters 再填写 args。需要跨节点并发时传 concurrency（1–16），同一 nodeId 仍按顺序执行。stopOnError 为 false 时继续执行全部并在 results 逐项返回结果或错误；stopOnError 为 true（默认）遇错停止派发并在错误信息中附 JSON 执行摘要（含已完成项），先核对已完成项再补缺。
精确画布操控：addNode/addNodes 支持可选 size；resizeNodes 批量改尺寸，alignNodes 做左中右/顶中底对齐、等距分布与行列宫格排列，groupNodes/ungroupNodes 管理画布分组，duplicateNodes 按配置克隆节点，setCanvasViewport 设置精确视口或按节点聚焦，updateEdges 批量改连线标签/动画/显隐。
依赖前一步结果的操作须等待完成；不同画布的独立操作可以并行，同一画布按调用顺序执行。用 getCanvasNodes/getCanvasEdges 只核对受影响节点、连接和业务输出；节点函数不存在或画布离线时说明具体问题。`,
  configRules: [],
  components: Object.fromEntries([
    "addNode", "addNodes", "moveNodes", "renameNodes", "nodeTools", "batchNodeTools", "connectNodes",
    "deleteEdges", "selectNodes", "arrangeCanvas", "fitCanvas",
  ].map(name => [name, "src/nodeFocusCard.vue"])),
}, import.meta.url);
