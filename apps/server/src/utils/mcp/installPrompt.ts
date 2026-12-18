import { operatorInfo, operatorSkill } from "@/utils/mcp/operatorSkill";

export type InstallClient = "auto" | "claude" | "codex";
type InstallOptions = { client?: InstallClient } & (
  | { stdio: { command: string; args: string[] } }
  | { endpoint: string; token: string }
);

export function buildInstallPrompt(options: InstallOptions) {
  const client = options.client ?? "auto";
  const stdio = "stdio" in options;
  const config = stdio ? { type: "stdio", ...options.stdio }
    : { type: "http", url: options.endpoint, headers: { Authorization: `Bearer ${options.token}` } };
  const json = JSON.stringify({ mcpServers: { superAgentTv: config } }, null, 2);
  const toml = stdio
    ? `command = ${JSON.stringify(options.stdio.command)}\nargs = ${JSON.stringify(options.stdio.args)}`
    : `url = ${JSON.stringify(options.endpoint)}\nhttp_headers = { Authorization = ${JSON.stringify(`Bearer ${options.token}`)} }`;
  const sections = [];
  if (client !== "codex") sections.push(`### Claude Code
合并用户配置 ~/.claude.json 的 mcpServers.superAgentTv，技能放 ~/.claude/skills/superagenttv/SKILL.md。若设置了 CLAUDE_CONFIG_DIR，按该客户端实际用户目录解析两处路径。

\`\`\`json
${json}
\`\`\``);
  if (client !== "claude") sections.push(`### Codex
使用 $CODEX_HOME/config.toml（默认 ~/.codex/config.toml）。合并已有表，清理本条旧传输方式冲突的字段和子表，不能重复追加同名表。技能放 ~/.agents/skills/superagenttv/SKILL.md。若已有旧版 ~/.codex/skills/superAgentTv，先核对当前版本发现路径，避免两份同名技能同时生效。

${client === "auto" && !stdio ? "将上方 JSON 的 superAgentTv.url、headers.Authorization 原值分别转为 TOML 的 url 和 http_headers 表内的 Authorization 字符串。表名为 [mcp_servers.superAgentTv]，tool_timeout_sec = 1800。不要写入 JSON 的 type 字段。" : `\`\`\`toml
[mcp_servers.superAgentTv]
${toml}
tool_timeout_sec = 1800
\`\`\``}`);
  if (client === "auto") sections.push("### 其他客户端\n用上方 JSON 的 superAgentTv 配置按本客户端官方格式映射到用户级 MCP 和技能目录。无法确定目录或不支持技能时说明缺项，不猜路径或改动别的客户端。");

  return `请为${client === "auto" ? "当前客户端（先识别客户端，只执行对应小节）" : client === "claude" ? " Claude Code" : " Codex"}安装或升级 Super-Agent-TV 的 superAgentTv MCP 与 superagenttv Skill。仅做安装和只读验证，不执行手册中的创作示例，不创建项目、生成媒体、调用模型或变更服务设置。

## 连接方式与范围
${stdio ? "使用同机 stdio，由桥接程序通过 --runtime 读取当前实例的凭证。保持应用运行。按数组原样传参，路径有空格也不拼成 shell 命令。不打开或复制运行信息文件。若路径在客户端不可用，回目标实例改选 HTTP 后重新复制。" : "使用 Streamable HTTP。配置含私密 Bearer 凭证，仅写入本用户受保护的客户端配置。不得回显密钥、输出配置全文、写入项目、提交仓库或写进 Skill。回环地址只能在同机访问。"}
先检查现有配置和 Skill。相同则跳过，变更前在用户私有目录做可恢复备份，保留其他服务、设置、注释和自定义技能。Skill 目录与 frontmatter name 均用全小写 superagenttv，服务配置键保持 superAgentTv。遇到旧版 superAgentTv 技能目录时先核对来源，不重复安装。仅合并 superAgentTv。切换传输方式时移除本条旧方式独有的 command、args、env 或 url、鉴权头等冲突字段，不混用两种传输。已有同名异源内容或无法确认的本地修改时先说明冲突。解析失败时停止写入，检查写入结果，写坏时只还原本次改动。不要关闭权限校验或修改全局审批策略。

${sections.join("\n\n")}

## 安装并核对 Skill
把文末两个独立标记行之间的全部内容原样保存为上述 SKILL.md，保留 YAML、示例代码块与末尾一个换行，UTF-8 无 BOM、LF。标记行和本安装说明不写入。SHA-256 应为 ${operatorInfo.sha256}。若标记缺失、内容被截断或摘要不符，保留旧文件，可通过已认证 MCP 的 resources/read 读取 ${operatorInfo.uri}，或从设置 → MCP 导出 Skill。不要自行补写。

## 验证与报告
1. 重新解析配置，检查服务唯一、传输参数和 Skill 摘要。若客户端需要重载且本轮无法加载，明确报告“已写入，待重连验证”，给出新会话验证步骤。
2. 重连后查 tools/list，用空对象 {} 调用 superAgentTv 的 getAppState，不加 target 或 args。检查 operatorSkill.sha256、capabilities.missingCanvasTools 和 pluginError。能返回状态即协议已通。connections 为空表示尚无界面连接，多个窗口不要默认选首项。已有唯一明确的画布时才调用 getCanvas 读取概览，不做写入测试。
3. 从 resources/list 返回的真实 URI 读取操作手册并比对摘要。如果目标画布已有 remote-freeCanvasNode，用 findCanvasNodes 和 getNodeTools 只读检查 node:getCanvasState、node:editCanvas、node:exportCanvas、node:generateImage 是否存在。没有现成节点时报告未验证，不创建测试节点。旧名称的同源安装须核对服务地址或启动路径，先备份再经用户确认迁移，避免同时加载两套服务或技能。\n4. 401 检查开关与凭证，连接失败检查进程、实际端口和客户端所在机器，404 会话失效先重新握手。画布工具缺失则检查画布操作插件是否已安装并启用。分别报告配置位置、Skill 校验、MCP 握手、画布可用性和未完成项。不要泄露凭证或项目内容。

<!-- BEGIN SUPER-AGENT-TV SKILL -->
${operatorSkill}<!-- END SUPER-AGENT-TV SKILL -->
`;
}
