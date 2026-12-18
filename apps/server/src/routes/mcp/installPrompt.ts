import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import { buildInstallPrompt } from "@/utils/mcp/installPrompt";

const clientSchema = z.enum(["auto", "claude", "codex"]).default("auto");
const transportSchema = z.enum(["auto", "http", "stdio"]).default("auto");

export default Router().get("/", validateFields({ client: clientSchema, transport: transportSchema }, "query"), (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const client = clientSchema.parse(req.query.client);
  const requested = transportSchema.parse(req.query.transport);
  const { enabled, endpoint, stdio, httpAvailable } = u.mcpRuntime.getClientRuntime(req);
  const transport = requested === "auto" ? (stdio ? "stdio" : "http") : requested;
  let prompt = "";
  if (transport === "stdio" && stdio) prompt = buildInstallPrompt({ client, stdio });
  if (transport === "http" && httpAvailable && endpoint) {
    prompt = buildInstallPrompt({ client, endpoint, token: u.mcpControl.getMcpSettings().token });
  }
  res.set("Cache-Control", "no-store").json(success({ enabled, available: !!prompt, endpoint, transport, client, prompt }));
});
