import { mkdir, readdir, realpath, rmdir } from "@super-agent-tv/file";
import { join, resolve } from "node:path";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import { t } from "@/lib/i18n";

const router = Router();

export default router.post("/", validateFields({
  name: z.string().min(1).max(200),
  parentDirectory: z.string().max(4096).optional(),
  useParentDirectly: z.boolean().optional(),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const name = u.workspace.validateProjectFolderName(req.body.name);
  const rawParent = typeof req.body.parentDirectory === "string" ? req.body.parentDirectory.trim() : "";
  const useParentDirectly = req.body.useParentDirectly === true;
  const workspaceRoot = await u.workspace.getWorkspaceRoot(req);
  const parent = rawParent
    ? await u.workspace.resolveWorkspace(req, rawParent)
    : workspaceRoot;

  const initialCanvas = `${JSON.stringify({ superAgentTvCanvas: true, nodes: [], edges: [], viewport: { x: 0, y: 0, zoom: 1 } }, null, 2)}\n`;

  if (useParentDirectly) {
    if (!rawParent || u.workspace.isSamePath(parent, workspaceRoot)) {
      return res.status(400).json(error("不能直接将工作区根目录作为单个项目目录，请先在资源管理器中选择一个空文件夹", null, 400));
    }
    const entries = await readdir(parent);
    if (entries.length > 0) {
      return res.status(409).json(error("所选文件夹不为空，请勾选“在所选位置下创建同名子文件夹”，或使用“打开已有项目”", { code: "ENOTEMPTY" }, 409));
    }
    await u.workspaceFile.writeWorkspaceFile(join(parent, "画布1.json"), initialCanvas, true);
    return res.set("Cache-Control", "no-store").json(success({ directory: parent, name }));
  }

  const target = resolve(parent, name);
  if (!u.workspaceFile.isWithin(parent, target) || u.workspace.isSamePath(parent, target)) {
    return res.status(400).json(error("项目名称不能超出所选保存目录", null, 400));
  }

  try {
    await mkdir(target, { mode: 0o700 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      return res.status(409).json(error(t`该位置已存在同名文件或文件夹“${name}”，请换一个项目名称`, { code: "EEXIST" }, 409));
    }
    if (code === "EACCES" || code === "EPERM") {
      return res.status(403).json(error("没有权限在该目录创建项目文件夹", null, 403));
    }
    throw err;
  }

  const directory = await realpath(target);
  if (!u.workspaceFile.isWithin(parent, directory) || u.workspace.isSamePath(parent, directory)) {
    await rmdir(target).catch(() => {});
    return res.status(403).json(error("创建的项目目录超出允许范围", null, 403));
  }

  try {
    await u.workspaceFile.writeWorkspaceFile(join(directory, "画布1.json"), initialCanvas, true);
  } catch (err) {
    await rmdir(directory).catch(() => {});
    throw err;
  }

  res.set("Cache-Control", "no-store").json(success({ directory, name }));
});
