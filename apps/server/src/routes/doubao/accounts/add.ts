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
    rawCookies: z.string().min(1).max(500000),
    label: z.string().max(120).optional(),
    loginAccount: z.string().max(254).optional(),
    notes: z.string().max(500).optional(),
    proxy: proxyInputSchema,
    batch: z.boolean().optional(),
    localStorage: z.record(z.string(), z.string()).optional(),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
    if (req.body.batch && req.body.loginAccount) throw Object.assign(new Error("批量导入后请逐个编辑登录账号"), { status: 400 });
    const result = await u.doubao.doubaoStore.addAccountsFromRaw({
      platform: req.body.platform === "dola" ? "dola" : "doubao",
      rawCookies: req.body.rawCookies,
      label: req.body.label,
      loginAccount: req.body.loginAccount,
      notes: req.body.notes,
      proxy: req.body.proxy,
      batch: req.body.batch,
      localStorage: req.body.localStorage,
    });
    // 导入后自动快速探测订阅档位与实时余额（单号等待，批量后台刷新避免阻塞）
    if (result.added.length === 1 && result.added[0]) {
      const id = result.added[0].id;
      await u.doubao.refreshDoubaoAccountEntitlement(id).catch(() => null);
      const refreshed = await u.doubao.doubaoStore.getAccount(id);
      if (refreshed) result.added[0] = u.doubao.doubaoStore.toPublic(refreshed);
    } else if (result.added.length > 1) {
      const ids = result.added.map(item => item.id);
      void (async () => {
        for (const id of ids) await u.doubao.refreshDoubaoAccountEntitlement(id).catch(() => null);
      })();
    }
    res.json(success(result, `已导入 ${result.added.length} 个账号`));
  },
);
