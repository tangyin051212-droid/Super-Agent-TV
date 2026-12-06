import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().delete(
  "/",
  validateFields({
    id: z.string().min(1).max(120),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
    const deleted = await u.doubao.doubaoStore.deleteAccount(req.body.id);
    if (!deleted) throw Object.assign(new Error("未找到指定豆包 / Dola 账号"), { status: 404 });
    res.json(success({ deleted: true }, "账号已删除"));
  },
);
