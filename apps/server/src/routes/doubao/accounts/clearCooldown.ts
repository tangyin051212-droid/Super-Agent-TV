import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().post(
  "/",
  validateFields({
    id: z.string().min(1).max(120),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
    const updated = await u.doubao.doubaoStore.clearCooldown(req.body.id);
    res.json(success(updated, "已重置账号冷却与异常状态"));
  },
);
