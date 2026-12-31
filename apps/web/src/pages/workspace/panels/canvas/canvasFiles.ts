import type { Edge, Node, ViewportTransform } from "@vue-flow/core";
import axios from "axios";
import type useWorkspaceFiles from "@/lib/workspaceFiles";
import { isCanvasFile } from "@/pages/workspace/canvasFile";
import { ASSET_ROOT, LEGACY_ASSET_ROOT, canvasAssetDirectory } from "@super-agent-tv/asset-paths";

/** 资产目录与 Agent 会话目录不参与画布发现：新布局用「资产」，旧布局用 assets。 */
function isAssetDirectoryName(name: string) {
  return name === ASSET_ROOT || name.toLowerCase() === LEGACY_ASSET_ROOT || name === ".agent";
}

type Files = ReturnType<typeof useWorkspaceFiles>;
type CanvasFile = { superAgentTvCanvas: true; nodes: Node[]; edges: Edge[]; viewport: ViewportTransform };

/** 旧的独立图片/视频节点已并入对应的生成节点，读取画布时就地改写节点类型与端口。 */
export const mergedNodeTypes: Readonly<Record<string, string>> = {
  "remote-imageNode": "remote-imageGenerationNode",
  "remote-videoNode": "remote-videoGenerationNode",
};

export function migrateCanvasNodes(nodes: Node[]) {
  for (const node of nodes) {
    const type = mergedNodeTypes[node.type ?? ""];
    if (!type) continue;
    node.type = type;
    const data = node.data as { label?: string; handles?: { id: string; type: string; dataType: string | string[]; label?: string }[] } | undefined;
    if (data?.label === "图片" || data?.label === "视频") data.label = type.endsWith("imageGenerationNode") ? "图片生成" : "视频生成";
    if (!Array.isArray(data?.handles)) continue;
    // 合并节点的入口统一为 in，输出端口沿用 image / video，连线无需改端口名。
    data.handles = data.handles.map(handle => handle.type === "target" ? { ...handle, id: "in" } : handle);
  }
}
export type DocumentNode = { canvasPath: string; nodeId: string; label: string; nodeType?: string; parentNode?: string };
export type DocumentNodeOptions = { canvasPath?: string; includeGroups?: boolean; signal?: AbortSignal; onError?: (path: string, error: unknown) => void };

export function remapNodeReferences(node: Pick<Node, "data">, ids: ReadonlyMap<string, string>) {  // 复制产生新节点，不能继承原节点的供应商任务身份。
  if (node.data) delete node.data.mediaTask;
  const remapReference = (value: string) => {
    try {
      const reference = JSON.parse(decodeURIComponent(value));
      if (Array.isArray(reference) && reference.length === 2 && ids.has(reference[0])) return encodeURIComponent(JSON.stringify([ids.get(reference[0]), reference[1]]));
    } catch { /* 普通文本不是节点参考标识。 */ }
    return value;
  };
  if (node.data?.referenceOrder && typeof node.data.referenceOrder === "object") {
    for (const [handle, order] of Object.entries(node.data.referenceOrder)) {
      if (Array.isArray(order)) node.data.referenceOrder[handle] = order.map(value => typeof value === "string" ? remapReference(value) : value);
    }
  }
  if (Array.isArray(node.data?.promptModel)) for (const line of node.data.promptModel) {
    if (!Array.isArray(line)) continue;
    for (const tag of line) if (tag?.type === "Custom" && typeof tag.html === "string") {
      tag.html = tag.html.replace(/(data-reference-id=["'])([^"']+)(["'])/g, (_match: string, before: string, value: string, after: string) => before + remapReference(value) + after);
    }
  }
}

export async function findRemainingCanvas(files: Files, excludedPath: string, signal?: AbortSignal) {
  const folders = [""];
  for (const folder of folders) {
    const { entries } = await files.list(folder, signal);
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.path === excludedPath || entry.path.startsWith(`${excludedPath}/`)) continue;
      if (entry.type === "directory") {
        if (!isAssetDirectoryName(entry.name)) folders.push(entry.path);
      } else if (/\.json$/i.test(entry.name) && await isCanvasFile(files, entry.path, signal)) {
        return { id: entry.path, name: entry.name.slice(0, -5) };
      }
    }
  }
}

export async function readCanvasFiles(files: Files, path = "", options: Omit<DocumentNodeOptions, "canvasPath"> = {}) {
  const { signal, onError } = options;
  signal?.throwIfAborted();
  const entries = path ? (await files.list(path.slice(0, path.lastIndexOf("/") + 1), signal)).entries.filter(entry => entry.path === path) : (await files.list("", signal)).entries;
  signal?.throwIfAborted();
  if (path && !entries.length) throw new Error("文件或目录不存在");
  const canvases: { id: string; name: string; data: CanvasFile }[] = [];
  for (let index = 0; index < entries.length; index++) {
    signal?.throwIfAborted();
    const entry = entries[index]!;
    try {
      if (entry.type === "directory") {
        if (!isAssetDirectoryName(entry.name)) entries.push(...(await files.list(entry.path, signal)).entries);
        continue;
      }
      if (!/\.json$/i.test(entry.name) || !await isCanvasFile(files, entry.path, signal)) continue;
      const data = await files.readJson<CanvasFile>(entry.path, signal);
      signal?.throwIfAborted();
      if (data?.superAgentTvCanvas !== true || !Array.isArray(data.nodes) || !Array.isArray(data.edges) || !data.viewport
        || ![data.viewport.x, data.viewport.y, data.viewport.zoom].every(Number.isFinite) || data.viewport.zoom <= 0
        || data.nodes.some(node => !node || typeof node.id !== "string" || !node.id || /[\\/\0]/.test(node.id) || [".", ".."].includes(node.id))) {
        throw new Error(`画布文件格式无效：${entry.path}`);
      }
      const ids = new Set(data.nodes.map(node => node.id));
      if (ids.size !== data.nodes.length || data.edges.some(edge => !edge || !ids.has(edge.source) || !ids.has(edge.target))) throw new Error(`画布节点或连线无效：${entry.path}`);
      canvases.push({ id: entry.path, name: entry.name.slice(0, -5), data });
    } catch (error) {
      signal?.throwIfAborted();
      if (!onError || axios.isCancel(error) || error instanceof Error && error.name === "AbortError") throw error;
      onError(entry.path, error);
    }
  }
  return canvases;
}


/** 判断目录是否存在，读取失败时视为不存在。 */
async function directoryExists(files: Files, path: string) {
  try { await files.list(path); return true; }
  catch { return false; }
}

export async function copyCanvasFiles(files: Files, path: string, target: string) {
  const canvases = await readCanvasFiles(files, path);
  if (!canvases.length) { await files.copy(path, target); return []; }
  const temporary = `.superAgentTvCopy${crypto.randomUUID()}`;
  const root = canvases.length ? (await files.list()).entries : [];
  const hasAssetRoot = (name: string) => root.some(entry => entry.type === "directory" && entry.path === name);
  const copiedAssets: string[] = [];
  let createdAssets = false;
  let copied = false;
  try {
    await files.copy(path, temporary);
    copied = true;
    for (const canvas of canvases) {
      const ids = new Map(canvas.data.nodes.map(node => [node.id, crypto.randomUUID()]));
      const paths = new Map<string, string>();
      // 新布局：资产按画布隔离，整体复制该画布的资产目录并重映射节点 ID。
      const sourceAssetDirectory = canvasAssetDirectory(canvas.id);
      const targetAssetDirectory = canvasAssetDirectory(target);
      if (hasAssetRoot(ASSET_ROOT) && await directoryExists(files, sourceAssetDirectory)) {
        await files.copy(sourceAssetDirectory, targetAssetDirectory);
        copiedAssets.push(targetAssetDirectory);
        for (const [id, next] of ids) {
          for (const sub of ["", "/图片", "/音频", "/视频"]) {
            paths.set(`${sourceAssetDirectory}${sub}/${id}`, `${targetAssetDirectory}${sub}/${next}`);
          }
        }
      }
      // 旧布局：按节点目录逐个复制。
      const legacyAssets = hasAssetRoot(LEGACY_ASSET_ROOT) ? (await files.list(LEGACY_ASSET_ROOT)).entries : [];
      const owned = new Set(legacyAssets.filter(entry => entry.type === "directory").map(entry => entry.name));
      for (const [id, next] of ids) {
        if (!owned.has(id)) continue;
        const destination = `${LEGACY_ASSET_ROOT}/${next}`;
        await files.copy(`${LEGACY_ASSET_ROOT}/${id}`, destination);
        copiedAssets.push(destination);
        paths.set(`${LEGACY_ASSET_ROOT}/${id}`, destination);
      }
      // ACT: 节点所属素材整体独立复制；未归属本画布节点的公共素材继续引用原文件。
      const remapPath = (value: string) => {
        const normalized = value.replaceAll("\\", "/");
        for (const [source, destination] of paths) if (normalized === source || normalized.startsWith(`${source}/`)) return destination + normalized.slice(source.length);
        return value;
      };
      const remapData = (value: unknown): unknown => {
        if (typeof value === "string") return remapPath(value);
        if (Array.isArray(value)) return value.map(remapData);
        if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, remapData(item)]));
        return value;
      };
      for (const node of canvas.data.nodes) {
        const id = node.id;
        const textPath = node.data?.textPath;
        node.id = ids.get(id)!;
        if (node.parentNode) node.parentNode = ids.get(node.parentNode) ?? node.parentNode;
        Object.assign(node, { selected: false });
        Reflect.deleteProperty(node, "initialized");
        node.data = remapData(node.data) as Node["data"];
        if (typeof textPath === "string" && !textPath.startsWith(`${ASSET_ROOT}/`)) {
          const destination = `${LEGACY_ASSET_ROOT}/${node.id}/content.md`;
          if (remapPath(textPath) !== destination) {
            if (!hasAssetRoot(LEGACY_ASSET_ROOT) && !createdAssets) {
              createdAssets = await files.mkdir(LEGACY_ASSET_ROOT).then(() => true, (error: { response?: { data?: { data?: { code?: string } } } }) => {
                if (error.response?.data?.data?.code !== "EEXIST") throw error;
                return false;
              });
              root.push({ name: LEGACY_ASSET_ROOT, path: LEGACY_ASSET_ROOT, type: "directory" });
            }
            if (!copiedAssets.includes(`${LEGACY_ASSET_ROOT}/${node.id}`)) {
              await files.mkdir(`${LEGACY_ASSET_ROOT}/${node.id}`);
              copiedAssets.push(`${LEGACY_ASSET_ROOT}/${node.id}`);
            }
            await files.copy(textPath, destination);
          }
          node.data.textPath = destination;
        }
        remapNodeReferences(node, ids);
      }
      for (const edge of canvas.data.edges) Object.assign(edge, { id: crypto.randomUUID(), source: ids.get(edge.source)!, target: ids.get(edge.target)!, selected: false });
      const suffix = canvas.id.slice(path.length);
      await files.writeJson(temporary + suffix, canvas.data);
      canvas.id = target + suffix;
      canvas.name = canvas.id.split("/").at(-1)!.slice(0, -5);
    }
    // 所有正文、素材和引用完成后才发布副本，目标已存在时仍由 rename 拒绝覆盖。
    await files.rename(temporary, target);
    copied = false;
    return canvases.map(({ id, name }) => ({ id, name }));
  } catch (error) {
    const cleanup = await Promise.allSettled([...copiedAssets, ...(copied ? [temporary] : [])].map(path => files.remove(path, true)));
    if (createdAssets) cleanup.push(...await Promise.allSettled([files.remove(LEGACY_ASSET_ROOT)]));
    if (cleanup.some(result => result.status === "rejected")) throw new Error(`复制失败且部分副本未能清理，请检查“${target}”：${error instanceof Error ? error.message : "文件操作失败"}`);
    throw error;
  }
}
