import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().post(
  "/",
  validateFields({
    id: z.string().min(1).max(120),
    pool: z.enum(["image", "video", "all"]).optional(),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
    const pool = req.body.pool ?? "all";
    const updated = await u.doubao.doubaoStore.resetAccountQuotaAndCooldown(req.body.id, pool);
    const label = pool === "image" ? "图片池" : pool === "video" ? "视频池" : "状态与双池 A 级";
    res.json(success(updated, `已恢复账号${label}`));
  },
);
