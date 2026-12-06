import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().post(
  "/",
  validateFields({
    accountId: z.string().min(1).max(120).optional(),
    wakeVm: z.boolean().optional(),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地 Muse 保活"), { status: 403 });
    const result = await u.muse.runMuseKeepalive({
      accountId: req.body.accountId,
      wakeVm: req.body.wakeVm,
    });
    res.json(success(result, "保活检查已完成"));
  },
);
