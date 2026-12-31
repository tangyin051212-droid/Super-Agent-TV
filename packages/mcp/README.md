# @super-agent-tv/mcp

Super-Agent-TV（底层包名 `@super-agent-tv/mcp`）的独立 MCP 适配包。宿主提供独立的本机 HTTP 监听端口，同时保留现有 Server 的 `/mcp` 路径；stdio 入口只连接正在运行的 Super-Agent-TV，不创建第二个应用进程。使用官方 MCP TypeScript SDK v2 的 Streamable HTTP 会话传输，兼容 2025 年版客户端协议并支持取消工具调用。

已验证 `2025-03-26`、`2025-06-18`、`2025-11-25` 初始化、SDK v2 自动协商回退、HTTP/stdio 工具调用与取消。未启用 2026 年版无会话 HTTP 协议。

## 开启

1. 启动 Super-Agent-TV，进入 **设置 → MCP**，打开开关。MCP 服务名为 `superAgentTv`，外部技能名为 `superagenttv`（全小写）。
2. 在“一键安装提示词”选择自动识别、Claude Code 或 Codex。同机优先 stdio，桥接程序读取本机运行信息，提示词只带启动路径和参数。显式选 HTTP 时提示词、剪贴板与导出文件含凭证，请仅提供给可信客户端。远程 HTTP 明文页面不生成带密钥的配置，须使用 HTTPS。
3. 点击 **复制安装提示词**，在目标客户端粘贴。按当前用户范围合并配置，只维护一份同名 Skill。Claude Code 默认使用 `~/.claude/skills/superagenttv/SKILL.md`，Codex 默认使用 `~/.agents/skills/superagenttv/SKILL.md`。重复安装须保留其他服务和本地自定义内容。
4. 重连后以 `{}` 调用 `getAppState`。返回状态即 MCP 可用，`connections` 为空表示没有页面连接。多页面按实际 `id` 和 `state.directory` 绑定。`capabilities` 包含 `toolCount`、`operationCount`、`missingCanvasTools` 和页面数。缺少画布工具时核查 `pluginError` 与画布操作插件。源码运行需先构建工具产物 `build/tools`，只构建服务端不会生成这些插件。
5. `operatorSkill.uri` 指向 `super-agent-tv://operator/SKILL.md`，`operatorSkill.sha256` 可用于核对安装文件（UTF-8 无 BOM、LF、末尾一个换行）。该资源与页面导出及提示词共用正文。旧版安装可重新复制提示词升级。应用内 `data/skills` 会保留已安装内容，更新前请先核对本地定制。

开关默认关闭。访问凭证由设置管理；关闭或更换凭证会取消进行中的控制调用。画布、节点、当前文档和切换项目等界面操作需要打开的 Super-Agent-TV 窗口或网页。服务端文件、技能和媒体能力可以在没有前端连接时使用指定的工作区目录；Linux 部署的目录必须位于 `data/workspaces` 内。

本机 MCP 默认地址为 `http://127.0.0.1:10588/mcp`，仅监听本机回环地址。可在 **设置 → MCP** 手动修改首选端口，保存后自动切换 MCP 服务，无需重启 Super-Agent-TV。MCP 端口独立于桌面页面的随机端口，切换只影响 MCP 监听服务。

首选端口已被占用时，实例会向后顺延尝试端口；达到重试上限仍无法监听时报告失败。切换端口时先监听新地址，成功后再关闭旧地址；切换失败时保留原地址，并在设置中显示错误。多开时每个实例使用自己的实际地址，例如 `10588`、`3002`，请从目标实例的设置中复制配置。实际顺延端口不会覆盖保存的首选端口，已有实例也不会因较低端口空闲而自动迁移。共用同一 `data` 目录的实例共用首选端口、MCP 开关和访问凭证；保存新的首选端口后，各实例会自动应用并分别顺延。这些配置不是各窗口独立设置。

实际地址改变后，请从目标实例重新复制外部客户端的 HTTP 或 stdio 配置并重新连接。

## Streamable HTTP

将设置中给出的 MCP 地址填入支持 HTTP 的客户端，同时设置请求头：

```text
Authorization: Bearer <设置中的访问凭证>
```

不同客户端配置字段可能不同；以下为常见结构：

```json
{
  "mcpServers": {
    "superAgentTv": {
      "type": "http",
      "url": "http://127.0.0.1:<实际端口>/mcp",
      "headers": { "Authorization": "Bearer <访问凭证>" }
    }
  }
}
```

从本机访问设置时显示独立 MCP 监听地址；从远程访问设置时保留页面公网地址下的 `/mcp`。Linux 远程部署请通过 HTTPS 反向代理转发宿主 Server 的 `/mcp`，保留 Authorization 请求头，不将访问凭证写入 URL；本机回环监听地址不能直接用于远程连接。

MCP 凭证只保护 MCP 入口。现有 Web 页面及其接口本身就是管理端，不属于全站认证方案；Linux 远程部署应由反向代理身份认证或私有网络等部署侧措施保护整个站点。

## stdio

优先点击目标实例设置中的 **复制 stdio 配置**，其中已填写当前宿主的运行时、入口产物和运行信息文件的绝对路径。以下仅为配置结构示意：

```json
{
  "mcpServers": {
    "superAgentTv": {
      "command": "node",
      "args": ["<build/mcp/stdio.js 绝对路径>", "--runtime", "<运行信息文件绝对路径>"]
    }
  }
}
```

运行信息按实际 MCP 端口保存，例如 `data/mcpRuntime10588.json`、`data/mcpRuntime3002.json`，仅在 MCP 开启时生成。格式为 `{ "pid": 进程ID, "url": "http://127.0.0.1:端口/mcp", "token": "访问凭证" }`，由宿主维护；关闭或退出时只删除仍属于当前进程的文件。只允许连接本机地址；macOS/Linux 上文件必须属于当前用户且权限为 `0600`。

stdio 配置绑定所选数据目录内的实际端口，不会自动跟随某个窗口。修改首选端口或重启后，如果实际端口改变，需要从目标实例重新复制配置；重启后若仍取得原端口，重新连接 MCP 即可。多开顺序变化后，同一端口可能属于另一实例，连接前应核对目标实例的实际地址，并通过 `getAppState` 确认页面与工作区。各实例的 MCP 会话分别维护。

旧版共用的 `data/mcpRuntime.json` 不再作为运行信息别名维护；升级后请重新复制 stdio 配置。

也可以显式传入 URL，并从环境变量读取访问凭证：

```json
{
  "mcpServers": {
    "superAgentTv": {
      "command": "node",
      "args": ["<build/mcp/stdio.js 绝对路径>", "--url", "https://<服务域名>/mcp", "--token-env", "SUPER_AGENT_TV_MCP_TOKEN"],
      "env": { "SUPER_AGENT_TV_MCP_TOKEN": "<访问凭证>" }
    }
  }
}
```

Node.js 需要 20 或更新版本，也支持 Bun。源码开发可使用 `bun packages/mcp/src/stdio.ts`。stdio 的 stdout 只传输 MCP 消息，错误写入 stderr；桥接工具列表与调用，以及资源列表、读取和模板列表，保留取消信号。每次工具调用最长等待 30 分钟，异步生成节点按节点契约返回启动结果。

## Skill

- `packages/skills/canvas/SKILL.md`（`version: "2.6.0"`）面向外部与内置 Agent 的画布操作指南；外部 MCP 手册为 `packages/mcp/skills/superAgentTv/SKILL.md`（`version: "3.2.0"`），随包打包到 `build/mcp/skills/superAgentTv/SKILL.md`，也可以从 **设置 → MCP** 导出，或直接使用 **一键安装提示词** 自动完成 MCP 配置、Skill 安装与连通性校验。手动安装时将正文放入客户端的 `superagenttv/SKILL.md`，不要同时保留多个可激活的版本。

Skill 介绍 Super-Agent-TV 的实时画布、全量内置节点（图片/视频/统一语音与本地 TTS/自由画布/老照片修复/SeedVR2 放大/3D 白模预演）、多渠道模型（豆包/Dola、Muse、ComfyUI、本地模型与云端 API）、规范资产目录（`资产/<画布名>/...`）及 `appOperation` 的操作顺序。连接 MCP 不会自动安装 Skill；不安装 Skill 也能根据工具说明调用。

## 全局技能资源

全局 `data/skills` 中已安装技能的主文和附属文件通过标准 MCP resources 提供给外部 Agent：

1. 调用 `resources/list` 发现文件及其 URI。
2. 将返回的 URI 传入 `resources/read`，读取所需技能或附属资料。

URI 结构为 `super-agent-tv://skills/<技能名称编码>/<技能内文件路径分段编码>`。技能名称整体使用 `encodeURIComponent`，文件路径中的每段独立编码并保留 `/` 层级；使用列表返回的 URI 即可，无需猜测磁盘路径。

资源接口和工具共用 MCP 开关及 Bearer 凭证。每次请求读取最新目录或文件，stdio 桥接也会刷新上游资源，不缓存技能内容；不提供资源订阅或变更推送，模板列表为空。资源读取不会执行技能中的脚本，也不会自动安装 Skill 到外部客户端。

## 工具约定

`getAppState` 使用 `{}`，先发现连接及工作区。其余业务工具使用以下结构，实际可用字段以 `tools/list` 返回的 JSON Schema 为准：

```json
{
  "target": { "connectionId": "连接 ID", "directory": "工作区绝对路径", "canvasId": "目标画布 ID" },
  "args": { "工具原有参数": "值" }
}
```

`target` 及其字段可选，操作画布时建议明确传入 `connectionId`、`directory` 和 `canvasId`。画布工具可用 `target.canvasId` 或 `args.canvasId` 指定工作区内的画布文件路径，例如 `画布1.json`，无需切换当前显示画布；两者同时填写时必须一致。未指定时使用调用开始时的当前画布。同一页面的不同画布可以并行控制，同一画布的命令按顺序执行；新增、切换、重命名画布及应用界面操作仍与其他控制命令互斥。`switchCanvas` 的 `args.canvasId` 表示切换目的地，不要求与 `target.canvasId` 一致。普通应用工具中的 `target.canvasId` 仍用于校验当前画布；切换项目或重命名后重新读取状态，更新目标 ID。

`runAgent` 的 `target.canvasId` 指定本轮初始画布；内置 Agent 可在后续画布工具的 `args.canvasId` 中选择其他画布，界面无需跟随。`getAppState` 中的 `canvasIds` 列出页面已加载的画布，包含后台画布；这些画布同样禁止通过原始文件写入或移动覆盖。

画布工具与内置 Agent 共用已有实现。`getCanvas` 默认返回概览，按需附带分页的画布列表或节点类型；`findCanvasNodes` 筛选定位节点，`getCanvasNodes` 按 ID 和字段（含 `size`、`parent`）读取详情，`getCanvasEdges` 分页查询局部连接，`getNodeTools` 查询目标节点完整函数 schema，再通过 `nodeTools` 或 `batchNodeTools` 调用。每次读取限制为 64 KiB，使用 `hasMore/nextCursor` 续读，空结果也可能仍需扫描；大节点字段可通过 `path` 和 `textOffset/textLimit` 或 `valueOffset/valueLimit` 分段读取。全图任务按批推进并保留摘要和游标，不注入全量节点函数。插件禁用、目标不匹配、连接断开时返回明确错误。

批量与并发：`batchNodeTools` 每批 1–64 项，支持 `concurrency`（1–16，默认 1）跨不同 `nodeId` 并行、同一 `nodeId` 保持输入顺序串行；`stopOnError:false` 返回逐项 `result`/`error` 与 `succeededCount/failedCount`，`stopOnError:true`（默认）停止派发并在错误 JSON 摘要中附带已完成项，恢复时先核对再补缺、不重放整批。外层画布精细控制提供 `moveNodes`、`resizeNodes`、`alignNodes`、`arrangeCanvas`、`groupNodes`/`ungroupNodes`、`duplicateNodes`、`setCanvasViewport`（支持精确 `x/y/zoom` 或 `fit`）、`updateEdges`。

节点/连线查询每页最多扫描 2000 项；`totalNodes/totalEdges` 是画布总量，`selectedOnly` 为现场筛选。名称匹配全文，结果名称预览最多 512 字符。详情和函数查询的节点 ID 不能重复；正偏移要求 `path`，路径最多 64 层、2048 JSON UTF-8 字节，`pathDepthLimit` 表示达到深度限制。整理、适配视口和删除回执中的 ID 最多 100 项，并附实际计数及截断标志；不能因回执缩略重复执行。`nodeTools`/`batchNodeTools` 的控制链路与画布队列超时为 10 分钟（普通画布命令 2 分钟），单个节点函数默认超时 120 秒（声明更长超时的工具如 `processAudio` 为 10 分钟）。

| 能力 | 调用方式 |
| --- | --- |
| 应用管理与渠道运维 | `listAppOperations` 支持 `{ "args": {} }` 列出目录、`{ "args": { "query": "关键词" } }` 按名称/描述筛选，或 `{ "args": { "name": "操作名" } }` 读取单项 schema；随后 `appOperation` 使用 `{ "args": { "name": "操作名", "parameters": {} } }` 执行。覆盖：语言/媒体模型目录（`listAiModels`/`listMediaModels`）、项目目录巡检与删除（`listWorkspaceDirectories`/`inspectProjects`/`removeProject`）、ComfyUI 本地服务、豆包/Dola 账号池与 VIP 检测、Muse 额度与保活、本地 Breeze-TTS-2 语音合成与音色库、本地 ONNX 模型状态、节点/工具/技能/文件扩展/Agent 团队管理、媒体供应商、全局素材库、Agent 历史会话与自动化任务；以实际返回的操作列表和 schema 为准。 |
| 工作区绑定操作 | 会话管理、自动化任务以及本地 TTS 写入（`speakTts`/`convertTtsVoice`/`saveTtsVoice`）通过 `appOperation` 调用时，工作目录由 `target.directory` 或指定页面的工作区自动注入，不在 `parameters` 中另填 `directory`。 |
| 委托内置 Agent | 按用户请求调用 `runAgent`，先用 `appOperation({ name: "listAiModels", parameters: {} })` 查询已配置模型，再传入 `providerId`、`modelId`、`prompt`，可选 `sessionFile` 继续已有对话；等待本轮完成后返回回复及对话文件。调用会使用配置的模型。 |
| 文件和媒体传输 | `workspaceFiles` 的 `action` 支持 `list`、`mkdir`、`rename`、`remove`、`readBinary`、`writeBinary`。二进制通过 Base64 传输，解码后不超过 20 MiB；写入默认 `exclusive: true`，不覆盖已有文件。规范项目资产位于 `资产/<画布名>/<图片\|音频\|视频>/<nodeId>/...` 与 `资产/<画布名>/<nodeId>/content.md`（兼容旧版 `assets/`）。文本读写复用已启用的文件工具。 |
| 文档编辑 | 先 `getDocument` 取得 `text`，再 `writeDocument` 传入新 `text` 和原文 `expectedText`；原文不匹配时拒绝写入。已打开的画布和文档拒绝通过原始文件操作修改，应使用对应界面工具。 |

管理结果中的供应商密钥、Cookie、鉴权头等敏感字段统一显示为 `[REDACTED]`。不要将读到的脱敏对象整体回写；按操作 schema 提交需要修改的字段，必须提供密钥时填写真实值。

在已登录插件市场账号时，`searchPluginMarket` 可按关键词和类型搜索插件，无需打开工作区。调用 `installMarketPlugin` 时传入搜索结果的 `args.id`，用户在指定的本机页面确认后才会下载。本地自部署未登录市场账号时，可直接通过 `appOperation` 管理已安装插件或安装本地/远程插件源；安装节点、工具、技能或添加媒体供应商都会在页面请求用户确认。

安装并启用开发工具后，MCP 在 `tools/list` 中提供 `developPlugin`。本机 HTTP 或 stdio 客户端可直接用 `guide` 读取 SDK 指南，用 `build` 和显式的 `target.directory` 构建该工作区内的插件。远程开发调用需要连接已打开的本机工作区页面。安装与上传都在工作区界面中确认或提交。

## 自由画布节点 2.1

自由画布使用已有 `getNodeTools`、`nodeTools` 和 `batchNodeTools`，不在 MCP 顶层重复注册编辑器。内置 Agent 与外部客户端使用同一节点实例、相同权限和工作区保存队列。初次接入时读取 `super-agent-tv://operator/SKILL.md`，已启用的画布技能另有 `references/freeCanvas.md`；优先用 `resources/list` 中的地址。

操作顺序：`node:getCanvasState` → `node:editCanvas`（expectedRevision + operations）→ 回读 → `node:exportCanvas` 本地导出或 `node:getConfig` → `node:setConfig` → 获准后 `node:generateImage`。`node:setCanvasView` 切换工具、视角和结果；`node:canvasHistory` 按批次撤销/重做；`node:stopCanvasGeneration` 指定 runId。详细参数见 [操作手册](skills/superAgentTv/SKILL.md#自由画布精细控制)。

## 统一音频节点、音乐生成与音频后期

新建音频、配音、语音克隆或音乐生成统一使用 `remote-audioGenerationNode`（旧 `remote-audioNode`/`remote-voiceGenerationNode` 仅兼容历史画布）。节点函数：

| 函数 | 用途 |
| --- | --- |
| `node:getConfig` / `node:setConfig` | 查询/修改 `voiceMode`（`cloud`/`design`/`clone`/`convert`）、模型与 `language/sampleRate/format/other`、`text/instruction/voiceId/refText/reference/source`；`other` 按模型 `rules` 校验字段、选项与数值范围；模型须与当前参考兼容，不静默换模型 |
| `node:setPrompt` / `node:setAudio` | 写提示词（本地语音模式同步写 `text`）/ 挂载工作区已有音频路径 |
| `node:generateAudio` | 按当前模式后台非阻塞启动并立即返回 `generating`（含本地 Breeze-TTS-2 语音模式，不再同步阻塞或受 120 秒误杀） |
| `node:generateMusic` | 音乐生成专用入口：支持豆包 SeedMusic（`doubao`/`doubao-music`，纯文本、扣豆包点数）与 Gemini Lyria（`geminiWeb`/`gemini-web-music`，`other` 参数 `duration` short/full、`vocals` auto/instrumental/vocal、`genre`，可带图片/视频上下文，固定 `mp3`） |
| `node:processAudio` | 本地音频后期（FFmpeg / 本地 ONNX，独立输出目录不覆盖原文件，`applyToOutput` 可选设为节点输出）：`audioClip`/`audioSplit`/`audioSpeed`/`audioMerge`/`audioFade`/`duckMusic`/`separateVocals`/`transcribe`/`audioDenoise`/`denoiseSpeech`/`audioPitch` 等 23 种 `action`，超时上限 10 分钟 |
| `node:getGenerationStatus` / `node:cancelGeneration` | 统一查询/取消云端生成、本地语音合成（`activeTaskKind:"voice"`）和音频后期任务（`activeTaskKind:"audioTool"`） |

## 报价和原任务复查

`listAppOperations` 返回 `parameters` 输入结构和 `requiresWorkspace`。需要工作区时明确传入 `target.directory` 或选定已打开项目的连接。目录由服务注入，查询历史画布时通过 `parameters.canvasPath` 指定画布相对路径。

| 操作名 | 使用条件与结果 |
| --- | --- |
| `getMediaPrice` | 按 `mediaType` 选择 image、video 或 audio 分支，传 `providerId`、`modelId`、`prompt` 及实际规格。可给空提示词。不会启动生成，null 表示未知。 |
| `getMediaBalance` | 只传 `providerId`，查询已配置供应商的余额，保留原始单位。 |
| `getMediaTaskStatus` | 用 1–100 个原 `taskIds` 查询状态、进度和产物，运行中的任务可能继续回收。仅在确认恢复可恢复的中断任务时传 `resume:true`。 |
| `getMediaTaskStatus` 的 `taskIds` 来自生成或状态响应中的原 `taskId`；豆包、Dola、Muse 取消本地等待后仍可用它核对平台侧结果。 |

画布生成前后用 `node:getGenerationStatus` 对照 `task`、`tasks` 和当前产物。停止等待不能保证平台撤单或退费。豆包与 Dola 每个账号独占一个浏览器会话，同账号串行、不同账号可并行。用 `getDoubaoStatus` 查看最近状态，`testDoubaoAccount` 复核登录。`saveMuseConfig` 的 `concurrency` 为总并发（1–16），`perAccount` 为单账号并发（1–4）。

## 宿主接入

```ts
import { createMcpRouter } from "@super-agent-tv/mcp";

const mcp = createMcpRouter({
  getTools: async () => tools,
  authorize: request => verifyMcpAccess(request),
  resources: {
    list: signal => listGlobalSkillFiles(signal),
    read: (uri, signal) => readGlobalSkillFile(uri, signal),
  },
});
app.use("/mcp", mcp);
```

每项工具包含 `name`、`description`、`inputSchema`（JSON Schema）与 `execute(args, signal)`。SDK 校验工具输入，普通结果转换为文本与结构化结果，已有工具的 content 保留为 MCP 内容块；执行异常返回 `isError: true`。`mcp.close()` 释放协议资源，业务任务的取消由宿主同时处理。

`resources` 可选，提供时声明 MCP 资源能力。`list(signal)` 返回 `Promise<Resource[]>`，`read(uri, signal)` 返回 `Promise<ReadResourceResult>`；这两个官方 SDK 类型可从 `@super-agent-tv/mcp` 导入。目录扫描、URI 校验、文件读取和权限检查由宿主实现，包负责协议转发与取消信号传递。

宿主负责 MCP 开关、Bearer 凭证、Host/Origin 校验和工作区权限。包不依赖 `apps/server/src` 或前端组件，也不自行创建 HTTP 监听端口。

```sh
bun run --filter @super-agent-tv/mcp typecheck
bun run --filter @super-agent-tv/mcp build
```

产物位于 `build/mcp/`，包括 HTTP 模块、stdio 入口、README 和 Skill。stdio 所需 SDK 已打包，可直接使用 Node.js/Bun 运行；独立导入 HTTP 模块时宿主需提供 Express 5。
