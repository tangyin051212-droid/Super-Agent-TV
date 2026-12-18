import axios from "axios";
import { registerApiLanguage } from "@/lib/i18n";

export type ProjectInspectInfo = {
  directory: string;
  exists: boolean;
  canDeleteDirectory: boolean;
  isWorkspaceRoot: boolean;
  inWorkspaceRoot: boolean;
  deleteReason: string | null;
  canvasCount: number;
  hasAssets?: boolean;
  updatedAt: number | null;
};

export type ProjectInspectResult = {
  workspaceRoot: string;
  items: Record<string, ProjectInspectInfo>;
};

const client = axios.create({ baseURL: "/api/workspaces", headers: { "x-super-agent-tv-workspace": "1" } });
registerApiLanguage(client);

const invalidNamePattern = /[\\/:*?"<>|\x00-\x1f]/;
const reservedNamePattern = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

export async function createWorkspaceProject(name: string, parentDirectory?: string, signal?: AbortSignal, useParentDirectly = false) {
  const { data } = await client.post<{ code: number; data?: { directory: string; name: string }; message?: string }>(
    "/create",
    {
      name,
      ...(parentDirectory?.trim() ? { parentDirectory: parentDirectory.trim() } : {}),
      ...(useParentDirectly ? { useParentDirectly: true } : {}),
    },
    { signal },
  );
  if (data.code !== 200 || !data.data?.directory) throw new Error(data.message || "创建项目失败");
  return data.data;
}

export async function inspectWorkspaceProjects(directories: string[], signal?: AbortSignal): Promise<ProjectInspectResult> {
  const { data } = await client.post<{ code: number; data?: ProjectInspectResult; message?: string }>(
    "/inspect",
    { directories },
    { signal },
  );
  if (data.code !== 200 || !data.data) throw new Error(data.message || "检查项目目录失败");
  return data.data;
}

export async function removeWorkspaceDirectory(directory: string, signal?: AbortSignal) {
  const { data } = await client.delete<{ code: number; data?: { directory: string }; message?: string }>(
    "/remove",
    { data: { directory }, signal },
  );
  if (data.code !== 200) throw new Error(data.message || "删除项目文件夹失败");
  return data.data;
}

export function validateProjectName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return "请输入项目名称";
  if (name.length > 120) return "项目名称不能超过 120 个字符";
  if (name === "." || name === ".." || invalidNamePattern.test(name) || /[. ]$/.test(name) || reservedNamePattern.test(name)) {
    return "项目名称不能包含 \\ / : * ? \" < > | 或非法结尾字符";
  }
  return null;
}

export function suggestProjectName(existingNames: Iterable<string>, baseName = "未命名项目") {
  const taken = new Set(Array.from(existingNames, item => item.trim().toLowerCase()));
  for (let index = 1; index <= 9999; index++) {
    const candidate = `${baseName} ${index}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${baseName} ${Date.now()}`;
}

export function sanitizePromptProjectName(prompt: string, existingNames: Iterable<string>) {
  const cleaned = prompt
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 20)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "")
    .replace(/[. ]+$/, "")
    .trim();
  if (!cleaned || validateProjectName(cleaned)) {
    return suggestProjectName(existingNames, "新创作");
  }
  const taken = new Set(Array.from(existingNames, item => item.trim().toLowerCase()));
  if (!taken.has(cleaned.toLowerCase())) return cleaned;
  return suggestProjectName(existingNames, cleaned);
}

export function normalizePathForCompare(path: string) {
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export function isParentDirectoryOfAny(directory: string, candidates: string[]) {
  const current = normalizePathForCompare(directory);
  if (!current) return false;
  return candidates.some(other => {
    const normalized = normalizePathForCompare(other);
    return normalized !== current && normalized.startsWith(`${current}/`);
  });
}

export function joinPreviewPath(parentDirectory: string, folderName: string) {
  const parent = parentDirectory.trim();
  const name = folderName.trim();
  if (!parent) return name;
  const separator = parent.includes("\\") ? "\\" : "/";
  const trimmedParent = parent.replace(/[\\/]+$/, "");
  return name ? `${trimmedParent}${separator}${name}` : trimmedParent;
}

export function formatShortPath(directory: string, workspaceRoot?: string) {
  const normalizedDir = directory.replaceAll("\\", "/").replace(/\/+$/, "");
  const normalizedRoot = workspaceRoot?.replaceAll("\\", "/").replace(/\/+$/, "") ?? "";
  if (normalizedRoot) {
    const lowerDir = normalizedDir.toLowerCase();
    const lowerRoot = normalizedRoot.toLowerCase();
    if (lowerDir === lowerRoot) return "默认工作区根目录";
    if (lowerDir.startsWith(`${lowerRoot}/`)) {
      return `默认工作区 / ${normalizedDir.slice(normalizedRoot.length + 1)}`;
    }
  }
  const parts = normalizedDir.split("/").filter(Boolean);
  if (parts.length <= 3) return directory;
  const prefix = normalizedDir.startsWith("/") ? "/" : `${parts[0]}/`;
  return `${prefix}…/${parts.slice(-2).join("/")}`;
}

export function formatRelativeTime(timestamp: number, localeCode: string) {
  const diffMs = Date.now() - timestamp;
  if (diffMs < 60_000) return "刚刚";
  if (diffMs < 3_600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  if (diffMs < 86_400_000) return `${Math.floor(diffMs / 3_600_000)} 小时前`;
  const days = Math.floor(diffMs / 86_400_000);
  if (days === 1) return "昨天";
  if (days < 7) return `${days} 天前`;
  return new Date(timestamp).toLocaleDateString(localeCode, { year: "numeric", month: "2-digit", day: "2-digit" });
}

export function extractErrorMessage(error: unknown, fallback: string) {
  if (axios.isAxiosError<{ message?: string }>(error)) {
    return error.response?.data?.message || fallback;
  }
  return error instanceof Error ? error.message : fallback;
}

export type HighlightPart = { text: string; match: boolean };

export function splitHighlightParts(text: string, rawQuery?: string): HighlightPart[] {
  const query = rawQuery?.trim();
  if (!query) return [{ text, match: false }];
  const lowerText = text.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const parts: HighlightPart[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const index = lowerText.indexOf(lowerQuery, cursor);
    if (index < 0) {
      parts.push({ text: text.slice(cursor), match: false });
      break;
    }
    if (index > cursor) parts.push({ text: text.slice(cursor, index), match: false });
    parts.push({ text: text.slice(index, index + query.length), match: true });
    cursor = index + query.length;
  }
  return parts.length ? parts : [{ text, match: false }];
}
