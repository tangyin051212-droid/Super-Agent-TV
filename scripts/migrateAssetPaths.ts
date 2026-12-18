/**
 * 旧项目资产迁移：assets/<nodeId>/… → 资产/<画布名>/{文本,图片,音频,视频}/<nodeId>/…
 *
 * 迁移原则：
 * - 按画布逐个处理，节点归属由其所在画布 JSON 决定。
 * - 画布 JSON 内的路径引用（含 data.textPath、outputs、任意字符串）同步改写。
 * - 目标已存在时不覆盖，跳过并记录。
 * - 单个画布失败不影响其他画布。
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { ASSET_ROOT, LEGACY_ASSET_ROOT, migrateLegacyAssetPath } from "../packages/assetPaths/index.ts";

export type MigrationPlanItem = {
  canvasId: string;
  from: string;
  to: string;
  kind: "text" | "media" | "unknown";
};

export type MigrationResult = {
  directory: string;
  canvases: number;
  moved: MigrationPlanItem[];
  rewritten: string[];
  skipped: { from: string; reason: string }[];
  failed: { canvasId: string; error: string }[];
};

async function exists(path: string) {
  try { await stat(path); return true; } catch { return false; }
}

async function listCanvasFiles(directory: string) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/\.json$/i.test(entry.name)) continue;
    const full = join(directory, entry.name);
    try {
      const head = (await readFile(full, "utf8")).slice(0, 4096);
      if (/^\s*\{\s*"superAgentTvCanvas"\s*:\s*true\s*[,}]/.test(head) || JSON.parse(head.trimStart())?.superAgentTvCanvas === true) {
        files.push(entry.name);
      }
    } catch { /* 非画布 JSON，跳过 */ }
  }
  return files;
}

async function listFilesRecursively(root: string, current = root): Promise<string[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(current, entry.name);
    if (entry.isDirectory()) files.push(...await listFilesRecursively(root, full));
    else if (entry.isFile()) files.push(relative(root, full).split(sep).join("/"));
  }
  return files;
}

/** 递归改写对象内所有命中旧路径前缀的字符串。 */
function rewritePaths(value: unknown, mapping: Map<string, string>): unknown {
  if (typeof value === "string") {
    const normalized = value.replaceAll("\\", "/");
    for (const [from, to] of mapping) {
      if (normalized === from || normalized.startsWith(`${from}/`)) return to + normalized.slice(from.length);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(item => rewritePaths(item, mapping));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewritePaths(item, mapping)]));
  }
  return value;
}

/** 生成单个画布的迁移计划，不落盘。 */
export async function planCanvasMigration(directory: string, canvasId: string) {
  const raw = JSON.parse(await readFile(join(directory, canvasId), "utf8"));
  const legacyRoot = join(directory, LEGACY_ASSET_ROOT);
  const mapping = new Map<string, string>();
  const plan: MigrationPlanItem[] = [];
  if (!await exists(legacyRoot)) return { plan, raw, mapping };

  const nodeIds = new Set<string>((raw.nodes ?? []).map((node: { id?: string }) => node.id).filter((id): id is string => typeof id === "string" && !!id));

  for (const nodeId of nodeIds) {
    const nodeDirectory = join(legacyRoot, nodeId);
    if (!await exists(nodeDirectory)) continue;
    const files = await listFilesRecursively(nodeDirectory);
    const targets: string[] = [];
    for (const file of files) {
      const legacyPath = `${LEGACY_ASSET_ROOT}/${nodeId}/${file}`;
      const target = migrateLegacyAssetPath(legacyPath, canvasId);
      if (!target) { plan.push({ canvasId, from: legacyPath, to: "", kind: "unknown" }); continue; }
      plan.push({ canvasId, from: legacyPath, to: target, kind: file.toLowerCase() === "content.md" ? "text" : "media" });
      // 逐文件精确映射：同一节点下文本与媒体会落到不同目录，前缀映射无法区分。
      mapping.set(legacyPath, target);
      targets.push(target);
    }
    // 仅当节点目录整体落到同一目标目录时，才补一条前缀映射兜底未列举的引用。
    const directories = new Set(targets.map(target => target.slice(0, target.lastIndexOf("/"))));
    if (directories.size === 1) {
      const [only] = [...directories];
      mapping.set(`${LEGACY_ASSET_ROOT}/${nodeId}`, only!);
    }
  }
  return { plan, raw, mapping };
}

/** 执行整个项目的迁移。 */
export async function migrateProjectAssets(directory: string): Promise<MigrationResult> {
  const result: MigrationResult = { directory, canvases: 0, moved: [], rewritten: [], skipped: [], failed: [] };
  const canvasFiles = await listCanvasFiles(directory);
  result.canvases = canvasFiles.length;

  for (const canvasId of canvasFiles) {
    try {
      const { plan, raw, mapping } = await planCanvasMigration(directory, canvasId);
      // 先改写画布 JSON 内的路径引用，再移动文件，避免中途失败留下悬空引用。
      if (mapping.size) {
        const rewritten = rewritePaths(raw, mapping);
        await writeFile(join(directory, canvasId), JSON.stringify(rewritten, null, 2), "utf8");
        result.rewritten.push(canvasId);
      }
      for (const item of plan) {
        if (item.kind === "unknown") { result.skipped.push({ from: item.from, reason: "无法判定媒体类型" }); continue; }
        const source = join(directory, item.from);
        const target = join(directory, item.to);
        if (!await exists(source)) { result.skipped.push({ from: item.from, reason: "源文件不存在" }); continue; }
        if (await exists(target)) { result.skipped.push({ from: item.from, reason: "目标已存在，不覆盖" }); continue; }
        await mkdir(join(target, ".."), { recursive: true });
        await rename(source, target);
        result.moved.push(item);
      }
    } catch (error) {
      result.failed.push({ canvasId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  // 清理迁移后遗留的空节点目录
  const legacyRoot = join(directory, LEGACY_ASSET_ROOT);
  if (await exists(legacyRoot)) {
    for (const entry of await readdir(legacyRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = join(legacyRoot, entry.name);
      try {
        if ((await readdir(full)).length === 0) await rm(full, { recursive: true });
      } catch { /* 保留非空目录 */ }
    }
    try {
      if ((await readdir(legacyRoot)).length === 0) await rm(legacyRoot, { recursive: true });
    } catch { /* 保留 */ }
  }

  return result;
}
