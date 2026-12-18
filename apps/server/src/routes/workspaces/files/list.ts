import { readdir } from "@super-agent-tv/file";
import { join, relative, sep } from "node:path";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const router = Router();

export default router.get("/", validateFields({
  directory: z.string().min(1).max(4096),
  path: z.string().max(4096).optional(),
  missingAsEmpty: z.literal("true").optional(),
}, "query"), async (req, res) => {
  const directory = await u.workspace.resolveWorkspace(req, req.query.directory as string);
  const relativePath = (req.query.path as string | undefined) ?? "";
  const missingAsEmpty = req.query.missingAsEmpty === "true" && !!relativePath;
  const { path } = await u.workspaceFile.resolveWorkspacePath(directory, relativePath, missingAsEmpty);
  const entries = await readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (missingAsEmpty && path !== directory && error.code === "ENOENT") return [];
    throw error;
  });
  res.set("Cache-Control", "no-store").json(success({
    directory,
    empty: entries.length === 0,
    entries: entries.filter(entry => entry.isFile() || entry.isDirectory()).map(entry => ({
      name: entry.name, path: relative(directory, join(path, entry.name)).split(sep).join("/"), type: entry.isDirectory() ? "directory" : "file",
    })).sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true })),
  }));
});
