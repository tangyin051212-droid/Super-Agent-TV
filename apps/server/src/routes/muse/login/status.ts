import { Router } from "express";
import u from "@/utils";
import { success } from "@/lib/responseFormat";

export default Router().get("/", (req, res) => {
  u.mcpControl.assertAppRequest(req);
  if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地 Muse 登录"), { status: 403 });
  res.set("Cache-Control", "no-store").json(success(u.muse.getInteractiveLoginStatus()));
});
