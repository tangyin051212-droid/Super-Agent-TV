import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().post(
  "/",
  validateFields({
    platform: z.enum(["doubao", "dola"]).optional(),
    values: z.record(z.string(), z.string().max(1000)).optional(),
    checks: z.record(z.string(), z.boolean()).optional(),
    clickActionId: z.string().max(80).optional(),
    clickLabel: z.string().max(120).optional(),
    pressEnter: z.boolean().optional(),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
    const state = await u.doubao.submitDoubaoLoginStep(req.body ?? {});
    res.json(success(state, state.message || "已提交登录步骤"));
  },
);
