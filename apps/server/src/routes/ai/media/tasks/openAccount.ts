import { Router } from "express";
import { z } from "zod";
import { canOpenTaskAccount } from "@/lib/mediaModelRequest";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import u from "@/utils";

const schema = z.strictObject({
  directory: z.string().min(1).max(4096),
  taskId: z.uuid(),
  nodeId: z.string().min(1).max(256),
  canvasPath: z.string().min(1).max(4096),
  accountWindowId: z.uuid(),
});

export default Router().post("/", validateFields(schema.shape), async (req, res) => {
  res.set("Cache-Control", "no-store");
  if (!canOpenTaskAccount(req)) {
    res.status(403).json(error("请在本机打开任务账号", null, 403));
    return;
  }
  const { directory, taskId, nodeId, canvasPath, accountWindowId } = schema.parse(req.body);
  const cwd = await u.workspace.resolveWorkspace(req, directory);
  try {
    await u.mediaTasks.openAccount(cwd, taskId, nodeId, canvasPath, accountWindowId);
  } catch (cause) {
    const status = (cause as { status?: number } | null)?.status;
    if (!(cause instanceof Error) || (status !== 404 && status !== 409)) throw cause;
    res.status(status).json(error(cause.message, null, status));
    return;
  }
  res.json(success());
});
