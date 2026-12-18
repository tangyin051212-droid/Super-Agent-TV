import { SuperAgentTv } from "./superAgentTv";
import type { Channel } from "./types";

const channels = new Map<string, Channel>([["superAgentTv", new SuperAgentTv()]]);

export function getChannel(): Channel {
  const source = channels.get(process.env.SUPER_AGENT_TV_CHANNEL?.trim() || "superAgentTv");
  if (!source) throw Object.assign(new Error("渠道未配置，请检查 SUPER_AGENT_TV_CHANNEL"), { status: 503 });
  return source;
}
