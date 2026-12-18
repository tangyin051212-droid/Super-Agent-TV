import { createHash } from "node:crypto";
import skill from "@super-agent-tv/mcp/skill" with { type: "text" };

// 文件导出、安装提示词和 MCP 资源共用相同字节，避免 Windows 换行导致校验不一致。
export const operatorSkill = `${skill.replace(/\r\n?/g, "\n").trimEnd()}\n`;
export const operatorInfo = {
  uri: "super-agent-tv://operator/SKILL.md",
  sha256: createHash("sha256").update(operatorSkill).digest("hex"),
};
