import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";

export default Router().get("/", async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
  const raw = String(req.query.platform ?? "");
  const platform = raw === "dola" ? "dola" : raw === "doubao" ? "doubao" : undefined;
  res.set("Cache-Control", "no-store").json(success(u.doubao.getDoubaoInteractiveStatus(platform)));
});
