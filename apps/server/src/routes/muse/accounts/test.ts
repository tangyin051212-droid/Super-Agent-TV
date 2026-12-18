import { Router } from "express";
import u from "@/utils";
import { error } from "@/lib/responseFormat";

export default Router().post("/", (req, res) => {
  u.mcpControl.assertAppRequest(req);
  if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地 Muse 账号管理"), { status: 403 });
  res.status(410).json(error("Muse 账号测试功能已移除", null, 410));
});
