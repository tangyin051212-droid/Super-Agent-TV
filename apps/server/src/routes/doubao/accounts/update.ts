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
    weight: z.number().int().min(1).max(20).optional(),
    subscription: z.enum(["free", "vip"]).optional(),
    rawCookies: z.string().max(200000).optional(),
    localStorage: z.record(z.string(), z.string()).optional(),
    proxy: proxyInputSchema,
    clearProxy: z.boolean().optional(),
    keepProxyPassword: z.boolean().optional(),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
    const { id, ...patch } = req.body;
    let updated = await u.doubao.doubaoStore.updateAccount(id, patch);
    if (typeof patch.rawCookies === "string" && patch.rawCookies.trim()) {
      await u.doubao.refreshDoubaoAccountEntitlement(id).catch(() => null);
      const refreshed = await u.doubao.doubaoStore.getAccount(id);
      if (refreshed) updated = u.doubao.doubaoStore.toPublic(refreshed);
    }
    res.json(success(updated, "豆包 / Dola 账号已更新"));
  },
);
