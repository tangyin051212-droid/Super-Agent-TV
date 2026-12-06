import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";
import { buildInstallPrompt } from "@/utils/mcp/installPrompt";

export default Router().get("/", (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const settings = u.mcpControl.getMcpSettings();
  const runtime = u.mcpRuntime.getMcpRuntime();
  const origin = u.mcpControl.getAppOrigin(req);
  const endpoint = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname) ? runtime.endpoint : `${origin}/mcp`;
  res.set("Cache-Control", "no-store").json(success({
    enabled: settings.enabled,
    available: settings.enabled && settings.token.length >= 32 && !!endpoint,
    endpoint: endpoint ?? null,
    prompt: endpoint && settings.token ? buildInstallPrompt({ endpoint, token: settings.token }) : "",
  }));
});
