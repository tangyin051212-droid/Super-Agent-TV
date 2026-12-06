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

  return `请把 Toonflow 接入到你当前这个 Coding 工具，让我之后可以直接在这里创建项目、画布和节点。先判断你自己是 Claude Code 还是 Codex，再按对应小节执行；两者都做也可以。

## 一、写入 MCP 配置

Toonflow MCP 服务地址：${endpoint}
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

不要改写、摘要或截断 SKILL.md 内容，也不要改动它的 YAML frontmatter。

## 三、验证连通性

配置写好后告诉我需要重启会话或新开一个会话。新会话里调用 Toonflow MCP 的 \`getAppState\`，参数必须是空对象 \`{}\`（它的 schema 不接受任何字段，传 \`{args:{}}\` 或 \`{target,args}\` 都会失败）。

连通成功的标志：返回里有 \`connections\` 数组且非空；此时把 \`connections[0].id\` 记下来，后面所有工具的 \`target.connectionId\` 都要用它。画布与节点操作要求 Toonflow 界面保持打开。

如果 \`connections\` 为空，说明 Toonflow 页面还没打开或 MCP 开关没开，请让我确认后重试。

## 四、之后可以让我做什么

- **创建工作空间 / 项目**：\`createProject\`，给 \`name\`（在 \`workspaceRoot\` 下建目录）或 \`directory\`（尚不存在的绝对路径），可选 \`canvasName\` 和 \`open\`。
- **创建画布**：\`addCanvas\`，给 \`name\`；省略时自动取未占用的「画布N」。
- **搭建节点流程**：\`addNodes\` 一次建全图（1–64 个）→ \`getCanvasNodes\` 读端口 → \`connectNodes\` 一次连完线 → \`arrangeCanvas\` 自动布局。
- **批量操作节点**：\`addNodes\`、\`moveNodes\`、\`renameNodes\`、\`deleteNodes\`、\`connectNodes\`、\`batchNodeTools\`（1–32 个节点函数调用）。
- **自动布局**：\`arrangeCanvas\`，\`direction\` 取 \`LR\` 或 \`TB\`，\`spacing\` 指定间距，\`nodeIds\` 只整理局部。

完整规则、参数约束和常见坑见下面的 SKILL.md。

---
## SKILL.md 全文

\`\`\`markdown
${skill}
\`\`\`
`;
}
