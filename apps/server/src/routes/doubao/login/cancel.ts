import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().post(
  "/",
  validateFields({ platform: z.enum(["doubao", "dola"]).optional() }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
    const state = await u.doubao.cancelDoubaoInteractiveSession(req.body?.platform);
    res.json(success(state, "已取消登录 / 验证会话"));
  },
);
