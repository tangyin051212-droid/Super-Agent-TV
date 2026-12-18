import { readdir, stat } from "@super-agent-tv/file";
import { ASSET_ROOT, LEGACY_ASSET_ROOT } from "@super-agent-tv/asset-paths";
import { join } from "node:path";
import { Router } from "express";
import { z } from "zod";
import u from "@/utils";
import { validateFields } from "@/lib/middleware";
import { success } from "@/lib/responseFormat";

const router = Router();
const maxInspectDirectories = 500;
const maxInspectCanvasCandidates = 40;
const inspectConcurrency = 8;

type InspectedProject = {
  directory: string;
  exists: boolean;
  canDeleteDirectory: boolean;
  isWorkspaceRoot: boolean;
  inWorkspaceRoot: boolean;
  deleteReason: string | null;
  canvasCount: number;
  hasAssets: boolean;
  updatedAt: number | null;
};

function isIgnoredDirectory(name: string) {
  return name === ASSET_ROOT || name.toLowerCase() === LEGACY_ASSET_ROOT || name === ".agent";
}

async function inspectOne(req: Parameters<typeof u.workspace.resolveWorkspace>[0], rawDirectory: string, workspaceRoot: string): Promise<InspectedProject> {
  let resolved: string;
  try {
    resolved = await u.workspace.resolveWorkspace(req, rawDirectory);
  } catch {
    return {
      directory: rawDirectory,
      exists: false,
      canDeleteDirectory: false,
      isWorkspaceRoot: false,
      inWorkspaceRoot: false,
      deleteReason: "工作目录不存在或无法访问",
      canvasCount: 0,
      hasAssets: false,
      updatedAt: null,
    };
  }

  const policy = await u.workspace.getProjectDeletePolicy(resolved, workspaceRoot);
  const directoryStat = await stat(resolved).catch(() => null);
  let updatedAt = directoryStat ? Math.round(directoryStat.mtimeMs) : null;
  let canvasCount = 0;
  let hasAssets = false;

  try {
    // ACT: 仅扫描项目根目录及一层子目录内前 40 个 JSON 候选，避免大项目列表阻塞响应；更深层画布会在进入项目后按需发现。
    const rootEntries = await readdir(resolved, { withFileTypes: true });
    const candidates: string[] = [];
    for (const entry of rootEntries) {
      if (entry.isDirectory() && (entry.name === ASSET_ROOT || entry.name.toLowerCase() === LEGACY_ASSET_ROOT)) {
        hasAssets = true;
      }
      if (candidates.length >= maxInspectCanvasCandidates) continue;
      if (entry.isFile() && /\.json$/i.test(entry.name)) {
        candidates.push(join(resolved, entry.name));
      } else if (entry.isDirectory() && !isIgnoredDirectory(entry.name)) {
        const subEntries = await readdir(join(resolved, entry.name), { withFileTypes: true }).catch(() => []);
        for (const sub of subEntries) {
          if (candidates.length >= maxInspectCanvasCandidates) break;
          if (sub.isFile() && /\.json$/i.test(sub.name)) {
            candidates.push(join(resolved, entry.name, sub.name));
          }
        }
      }
    }
    for (const filePath of candidates) {
      if (await u.workspaceFile.isCanvasJsonFile(filePath).catch(() => false)) {
        canvasCount++;
        const fileStat = await stat(filePath).catch(() => null);
        if (fileStat && (updatedAt === null || fileStat.mtimeMs > updatedAt)) {
          updatedAt = Math.round(fileStat.mtimeMs);
        }
      }
    }
  } catch {
    // 目录权限受限或扫描异常时保留已检查的存在性结果。
  }

  return {
    directory: resolved,
    exists: true,
    canDeleteDirectory: policy.deletable,
    isWorkspaceRoot: policy.isWorkspaceRoot,
    inWorkspaceRoot: policy.inWorkspaceRoot,
    deleteReason: policy.reason ?? null,
    canvasCount,
    hasAssets,
    updatedAt,
  };
}

export default router.post("/", validateFields({
  directories: z.array(z.string().min(1).max(4096)).max(maxInspectDirectories),
}), async (req, res) => {
  u.mcpControl.assertAppRequest(req);
  const workspaceRoot = await u.workspace.getWorkspaceRoot(req);
  const uniqueDirectories = [...new Set(req.body.directories as string[])];
  const items: Record<string, InspectedProject> = {};

  for (let index = 0; index < uniqueDirectories.length; index += inspectConcurrency) {
    const batch = uniqueDirectories.slice(index, index + inspectConcurrency);
    const results = await Promise.all(batch.map(async dir => [dir, await inspectOne(req, dir, workspaceRoot)] as const));
    for (const [dir, info] of results) items[dir] = info;
  }

  res.set("Cache-Control", "no-store").json(success({ workspaceRoot, items }));
});
