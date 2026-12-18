import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const proxyInputSchema = z
  .union([
    z.string().max(1024),
    z.object({
      server: z.string().max(512).optional(),
      username: z.string().max(256).optional(),
      password: z.string().max(512).optional(),
    }),
  ])
  .nullable()
  .optional();

export default Router().post(
  "/",
  validateFields({
    rawCookies: z.string().min(1).max(500000),
    label: z.string().max(120).optional(),
    loginAccount: z.string().max(254).optional(),
    notes: z.string().max(500).optional(),
    proxy: proxyInputSchema,
    batch: z.boolean().optional(),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地 Muse 账号管理"), { status: 403 });
    if (req.body.batch && req.body.loginAccount) throw Object.assign(new Error("批量导入后请逐个编辑登录账号"), { status: 400 });
    const result = await u.muse.addMuseAccounts(req.body);
    res.json(success(result, result.added.length > 1 ? `已导入 ${result.added.length} 个 Muse 账号` : "Muse 账号已添加"));
  },
);
