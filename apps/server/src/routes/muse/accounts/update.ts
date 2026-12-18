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

export default Router().put(
  "/",
  validateFields({
    id: z.string().min(1).max(120),
    label: z.string().min(1).max(120).optional(),
    loginAccount: z.string().max(254).optional(),
    enabled: z.boolean().optional(),
    notes: z.string().max(500).optional(),
    rawCookies: z.string().max(200000).optional(),
    proxy: proxyInputSchema,
    clearProxy: z.boolean().optional(),
    keepProxyPassword: z.boolean().optional(),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地 Muse 账号管理"), { status: 403 });
    const updated = await u.muse.updateMuseAccount(req.body);
    res.json(success(updated, "Muse 账号已更新"));
  },
);
