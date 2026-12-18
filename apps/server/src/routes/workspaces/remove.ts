import { lstat, rm } from "@super-agent-tv/file";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";

const router = Router();

export default router.delete("/", validateFields({
  directory: z.string().min(1).max(4096),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const resolved = await u.workspace.resolveWorkspace(req, req.body.directory);
  const info = await lstat(resolved);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return res.status(403).json(error("不能删除符号链接或非文件夹路径", null, 403));
  }

  const workspaceRoot = await u.workspace.getWorkspaceRoot(req);
  const policy = await u.workspace.getProjectDeletePolicy(resolved, workspaceRoot);
  if (!policy.deletable) {
    return res.status(403).json(error(policy.reason || "该目录受保护，不能直接删除", null, 403));
  }

  const release = u.workspaceFile.lockWorkspaceFiles([resolved], true);
  try {
    await rm(resolved, { recursive: true });
  } finally {
    release();
  }

  res.json(success({ directory: resolved }));
});
