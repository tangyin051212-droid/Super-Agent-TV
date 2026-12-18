import { Router } from "express";
import { z } from "zod";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";
import u from "@/utils";

export default Router().post("/", validateFields({
  directory: z.string().min(1).max(4096), canvasPath: z.string().min(1).max(4096),
  nodeId: z.string().min(1).max(512), mediaType: z.enum(["image", "video"]), taskId: z.uuid().optional(),
}), async (req, res) => {
  if (u.multiTenant.isEnabled()) throw Object.assign(new Error("多租户模式下不支持本地账号作品复查"), { status: 403 });
  const cwd = await u.workspace.resolveWorkspace(req, req.body.directory);
  res.set("Cache-Control", "no-store").json(success(await u.mediaTasks.review(cwd, req.body)));
});
