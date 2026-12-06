import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

export default Router().put(
  "/",
  validateFields({
    chromiumPath: z.string().max(1024).optional(),
    concurrency: z.number().int().min(1).max(16).optional(),
    imageTimeoutSec: z.number().int().min(60).max(1200).optional(),
    videoTimeoutSec: z.number().int().min(120).max(1800).optional(),
    preferPlatform: z.enum(["auto", "doubao", "dola"]).optional(),
  }),
  async (req, res) => {
    u.mcpControl.assertAppRequest(req);
    if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地豆包 / Dola 账号管理"), { status: 403 });
    const saved = await u.doubao.doubaoStore.saveConfig(req.body);
    res.json(success(saved, "豆包 / Dola 运行配置已保存"));
  },
);
