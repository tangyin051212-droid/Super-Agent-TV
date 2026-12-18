import { Router } from "express";
import u from "@/utils";
import { error, success } from "@/lib/responseFormat";
import { canSubmitReport, reportTransport } from "@/utils/feedback";

export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  if (!u.multiTenant.canSetup(req)) return res.status(403).json(error("仅允许本机提交反馈", null, 403));
  res.set("Cache-Control", "no-store");
  const transport = reportTransport();
  const ready = transport === "cli" ? await canSubmitReport().catch(() => false) : transport === "service";
  res.json(success({ transport, ready }));
});
