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
    platform: z.enum(["doubao", "dola"]).optional(),
    mode: z.enum(["add", "relogin", "verify", "session"]).optional(),
    accountId: z.string().max(120).optional(),
    label: z.string().max(120).optional(),
    proxy: proxyInputSchema,
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
    const state = await u.doubao.startDoubaoInteractiveSession(req.body);
    res.json(success(state, state.message));
  },
);
