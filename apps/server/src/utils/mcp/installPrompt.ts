import skill from "@toonflow/mcp/skill" with { type: "text" };

/**
 * 生成「一键安装提示词」：用户复制后粘贴给 Claude Code / Codex，
 * Agent 自行写入 MCP 配置、安装 SKILL.md 并验证连通性。
 *
 * 提示词内嵌 SKILL.md 全文，因为 /api/mcp/skill 需要页面 Origin 校验，
 * 外部 Agent 无法直接下载。
 */
export function buildInstallPrompt(options: { endpoint: string; token: string }) {
  const { endpoint, token } = options;
  const headers = { Authorization: `Bearer ${token}`, "x-toonflow-workspace": "1" };
  const claudeConfig = JSON.stringify({ mcpServers: { toonflow: { type: "http", url: endpoint, headers } } }, null, 2);
  const tomlHeaderLines = Object.entries(headers).map(([key, value]) => `${/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)} = ${JSON.stringify(value)}`).join("\n");

  return `请把 Super-Agent-TV MCP 接入到你当前这个 Coding 工具，让我之后可以直接在这里创建和管理项目、画布、节点，以及调用豆包/Dola、Muse、ComfyUI 本地工作流、本地 Breeze-TTS-2 语音合成和各类增强节点。先判断你自己是 Claude Code、Codex 还是其他支持 MCP 的客户端，再按对应小节执行；两者都做也可以。

## 一、写入 MCP 配置

Super-Agent-TV MCP 服务地址：${endpoint}
访问凭证（请原样写入，不要改写或省略）：${token}

### 如果你是 Claude Code

写入用户级配置 \`~/.claude.json\`（Windows 为 \`%USERPROFILE%\\.claude.json\`）的 \`mcpServers\` 下，或在项目根新建 \`.mcp.json\`。**保留文件里已有的其他服务器条目，只合并 toonflow 这一项**：

\`\`\`json
${claudeConfig}
\`\`\`

### 如果你是 Codex

追加到 \`~/.codex/config.toml\`（Windows 为 \`%USERPROFILE%\\.codex\\config.toml\`）。**保留文件里已有的其他 \`[mcp_servers.*]\` 段，不要覆盖**：

\`\`\`toml
[mcp_servers.toonflow]
url = ${JSON.stringify(endpoint)}
tool_timeout_sec = 600

[mcp_servers.toonflow.http_headers]
${tomlHeaderLines}
\`\`\`

## 二、安装操作手册

把本提示词末尾「SKILL.md 全文」小节的 Markdown 内容**原样**写入下面对应路径，目录不存在就先创建：

- Claude Code：\`~/.claude/skills/toonflow/SKILL.md\`
- Codex：\`~/.codex/skills/toonflow/SKILL.md\`
- 其他支持 Agent Skill 的工具：写入其技能目录下的 \`toonflow/SKILL.md\`

不要改写、摘要或截断 SKILL.md 内容，也不要改动它的 YAML frontmatter。

## 三、验证连通性

配置写好后告诉我需要重启会话或新开一个会话。新会话里调用 Super-Agent-TV MCP 的 \`getAppState\`，参数必须是空对象 \`{}\`（它的 schema 不接受任何字段，传 \`{args:{}}\` 或 \`{target,args}\` 都会失败）。

连通成功的标志：返回里有 \`connections\` 数组且非空；此时把 \`connections[0].id\` 记下来，后面所有工具的 \`target.connectionId\` 都要用它。画布与节点操作要求 Super-Agent-TV界面保持打开。

如果 \`connections\` 为空，说明页面还没打开或 MCP 开关没开，请让我确认后重试。

## 四、之后可以让我做什么

- **创建与管理项目**：\`createProject\` 给 \`name\`（在 \`workspaceRoot\` 下建目录）或 \`directory\`（尚不存在的绝对路径），可选 \`canvasName\` 和 \`open\`；\`openProject\` 切换已有项目；通过 \`appOperation\` 的 \`listWorkspaceDirectories\` / \`inspectProjects\` / \`removeProject\` 巡检与管理工作区。
- **创建与并行操作画布**：\`addCanvas\` 新建画布（省略 \`name\` 自动取「画布N」）；画布工具传 \`target.canvasId\` 可直接操作后台画布而不切换显示。
- **搭建节点流程**：\`getCanvas({ include: ["nodeTypes"] })\` → \`addNodes\` 一次建全图（1–64 个，默认尺寸 440×272）→ \`getCanvasNodes\` 读端口 → \`connectNodes\` 一次连完线 → \`arrangeCanvas\` 自动布局（\`direction\` 取 \`LR\` 或 \`TB\`，可选 \`spacing\` 与局部 \`nodeIds\`）。
- **驱动全量内置节点**：通过 \`getNodeTools\` + \`nodeTools\` / \`batchNodeTools\`（1–32 项）操控文本、统一图片生成（含参考过滤与 ComfyUI MJ 双采）、统一视频生成（豆包/Muse/ComfyUI 百万像素档位）、统一语音生成（云端音频 + 本地 Breeze-TTS-2 音色设计/克隆/替换）、自由画布、老照片修复、SeedVR2 3B 图片/视频放大与 3D 白模预演（TrumanMap）。
- **多渠道模型与系统运维**：通过 \`listAppOperations\` 按关键词发现并用 \`appOperation\` 查询模型目录（\`listAiModels\` / \`listMediaModels\`）、ComfyUI 状态、豆包/Dola 账号池与 VIP 分层、Muse 额度与保活、本地 TTS 合成与音色库、本地 ONNX 模型、技能/插件/扩展/团队及自动化任务。

完整规则、参数约束、规范资产目录（\`资产/<画布名>/...\`）和常见坑见下面的 SKILL.md。

---
## SKILL.md 全文

\`\`\`markdown
${skill}
\`\`\`
`;
}
