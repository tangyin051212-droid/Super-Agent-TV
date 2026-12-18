import axios from "axios";
import { ASSET_ROOT, LEGACY_ASSET_ROOT, canvasAssetDirectory } from "@super-agent-tv/asset-paths";
import type useWorkspaceFiles from "@/lib/workspaceFiles";

type CanvasAssetNode = { id: string; data?: unknown };

/** 收集其他画布仍在引用的旧布局节点目录，避免清理时误删共享素材。 */
function collectRetainedLegacyNodes(nodes: CanvasAssetNode[]) {
  const retained = new Set<string>();
  const pending = nodes.map(node => node.data);
  const visited = new WeakSet<object>();
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      const parts = value.replaceAll("\\", "/").split("/").filter(part => part && part !== ".");
      if (parts[0]?.toLowerCase() === LEGACY_ASSET_ROOT && parts[1] && !parts.includes("..")) retained.add(parts[1].toLowerCase());
    } else if (value && typeof value === "object" && !visited.has(value)) {
      visited.add(value);
      for (const item of Object.values(value)) pending.push(item);
    }
  }
  return retained;
}

/**
 * 删除画布时需要清理的资产目录。
 * 新布局资产按画布隔离，直接清理该画布的整个资产目录；
 * 旧布局仍按节点 ID 分散，只清理未被其他画布引用的节点目录。
 */
export function getCanvasAssetDirectories(nodes: CanvasAssetNode[], retainedNodes: CanvasAssetNode[], canvasId: string) {
  const retained = collectRetainedLegacyNodes(retainedNodes);
  const directories = [canvasAssetDirectory(canvasId)];
  // ACT: 仅清理节点所属目录，不把引用路径当作目录归属，避免误删共享目录。
  for (const id of new Set(nodes.map(node => node.id))) {
    if (!id || /[<>:"/\\|?*\x00-\x1f]/.test(id) || /[. ]$/.test(id)) continue;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)) continue;
    if (retained.has(id.toLowerCase())) continue;
    directories.push(`${LEGACY_ASSET_ROOT}/${id}`);
  }
  return directories;
}

export async function isCanvasFile(files: Pick<ReturnType<typeof useWorkspaceFiles>, "readText">, path: string, signal?: AbortSignal) {
  try {
    signal?.throwIfAborted();
    const headerBytes = 4096;
    const header = await files.readText(path, headerBytes, signal);
    signal?.throwIfAborted();
    if (!/^\s*\{/.test(header)) return false;
    // ACT: 自有保存格式将标记置于根对象首字段；其他顺序完整解析，避免嵌套标记误判。
    if (/^\s*\{\s*"superAgentTvCanvas"\s*:\s*true\s*[,}]/.test(header)) return true;
    try {
      return JSON.parse(header.trimStart())?.superAgentTvCanvas === true;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (new TextEncoder().encode(header).byteLength < headerBytes) return false;
    }
    const content = await files.readText(path, undefined, signal);
    signal?.throwIfAborted();
    return JSON.parse(content.trimStart())?.superAgentTvCanvas === true;
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SyntaxError) return false;
    // ACT: 扫描期间已消失或不可作为文件读取的条目跳过，权限及其他 IO 错误继续抛出。
    if (axios.isAxiosError(error) && [400, 404].includes(error.response?.status ?? 0)) return;
    throw error;
  }
}
