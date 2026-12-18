import { Router } from "express";
import { readdir, realpath, stat } from "@super-agent-tv/file";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { error, success } from "@/lib/responseFormat";
import { getRuntimePlatform } from "@/lib/platform";

const router = Router();

type QuickLocation = { label: string; absolutePath: string; kind: "workspace" | "folder" | "drive" };

async function listQuickLocations(workspaceRoot: string): Promise<QuickLocation[]> {
  const locations: QuickLocation[] = [{ label: "默认工作区", absolutePath: workspaceRoot, kind: "workspace" }];
  const home = await realpath(homedir()).catch(() => homedir());
  const candidates: Array<{ label: string; path: string }> = [
    { label: "桌面", path: resolve(home, "Desktop") },
    { label: "文档", path: resolve(home, "Documents") },
    { label: "用户目录", path: home },
  ];

  for (const candidate of candidates) {
    const actual = await realpath(candidate.path).catch(() => null);
    if (actual && (await stat(actual).catch(() => null))?.isDirectory()) {
      if (!locations.some(item => u.workspace.isSamePath(item.absolutePath, actual))) {
        locations.push({ label: candidate.label, absolutePath: actual, kind: "folder" });
      }
    }
  }

  if (process.platform === "win32") {
    const letters = "CDEFGHIJKLMNOPQRSTUVWXYZ";
    const drives = await Promise.all(
      [...letters].map(async letter => {
        const drive = `${letter}:\\`;
        const info = await stat(drive).catch(() => null);
        return info?.isDirectory() ? { label: `${letter} 盘`, absolutePath: drive, kind: "drive" as const } : null;
      }),
    );
    for (const item of drives) {
      if (item) locations.push(item);
    }
  } else {
    locations.push({ label: "根目录 /", absolutePath: "/", kind: "drive" });
  }

  return locations;
}

export default router.get("/", validateFields({
  path: z.string().max(4096).optional(),
  absolutePath: z.string().max(4096).optional(),
}, "query"), async (req, res) => {
  const root = await u.workspace.getWorkspaceRoot(req);
  const localBrowser = getRuntimePlatform().local && u.workspace.isLocalWorkspaceRequest(req);
  const requestedAbsolute = typeof req.query.absolutePath === "string" ? req.query.absolutePath.trim() : "";

  if (requestedAbsolute && !localBrowser) {
    return res.status(403).json(error("只能选择服务器工作区内的目录", null, 403));
  }

  let target: string;
  if (localBrowser && requestedAbsolute) {
    if (!isAbsolute(requestedAbsolute)) {
      return res.status(400).json(error("请输入完整的文件夹绝对路径", null, 400));
    }
    target = resolve(requestedAbsolute);
  } else {
    target = resolve(root, (req.query.path as string | undefined) ?? "");
    if (!u.workspaceFile.isWithin(root, target)) {
      return res.status(403).json(error("只能选择服务器工作区内的目录", null, 403));
    }
  }

  try {
    const directory = await realpath(target);
    if (!localBrowser && !u.workspaceFile.isWithin(root, directory)) {
      return res.status(403).json(error("只能选择服务器工作区内的目录", null, 403));
    }
    const entries = await readdir(directory, { withFileTypes: true });
    const inWorkspaceRoot = u.workspaceFile.isWithin(root, directory);
    const relPath = inWorkspaceRoot ? relative(root, directory).split(sep).join("/") : "";
    const parentDir = dirname(directory);
    const parentAbsolutePath = parentDir === directory ? null : parentDir;

    res.set("Cache-Control", "no-store").json(success({
      path: relPath,
      absolutePath: directory,
      parent: inWorkspaceRoot && relPath ? relative(root, parentDir).split(sep).join("/") : null,
      parentAbsolutePath: localBrowser ? parentAbsolutePath : (inWorkspaceRoot && relPath ? parentDir : null),
      localBrowser,
      workspaceRoot: root,
      quickLocations: localBrowser ? await listQuickLocations(root) : [],
      directories: entries.filter(entry => entry.isDirectory()).map(entry => ({
        name: entry.name,
        path: [relPath, entry.name].filter(Boolean).join("/"),
        absolutePath: resolve(directory, entry.name),
      })).sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true })),
    }));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return res.status(404).json(error("目录不存在", null, 404));
    if (code === "EACCES" || code === "EPERM") return res.status(403).json(error("没有权限访问此目录", null, 403));
    throw err;
  }
});
