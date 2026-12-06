/**
 * 画布资产命名规则（单一事实来源）。
 *
 * 项目内布局：
 *   <项目>/
 *     <画布名>.json                 画布工作流，与资产目录并列
 *     资产/
 *       <画布名>/                    子画布（画布文件名去掉 .json）
 *         <nodeId>/content.md        文本节点内容
 *         图片/<nodeId>/<文件>       图片
 *         音频/<nodeId>/<文件>       音频
 *         视频/<nodeId>/<文件>       视频
 *
 * 画布 JSON 仍放在项目根：服务端画布发现会跳过资产目录，
 * 只有项目根下的 .json 才会被识别为画布。
 */

/** 资产根目录名。画布发现与素材清理都以此名为准。 */
export const ASSET_ROOT = "资产";

/** 媒体类型目录名。 */
export const MEDIA_DIRECTORY = {
  image: "图片",
  audio: "音频",
  video: "视频",
} as const;

export type MediaKind = keyof typeof MEDIA_DIRECTORY;

/** 旧版资产根目录名，迁移与兼容读取使用。 */
export const LEGACY_ASSET_ROOT = "assets";

const UNSAFE_NAME = /[\\/:*?"<>|\x00-\x1f]/;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** 校验可用于目录名的标识：拒绝路径分隔符、穿越、保留名与首尾点空格。 */
function assertDirectoryName(name: string, label: string) {
  if (!name || name === "." || name === ".." || UNSAFE_NAME.test(name) || /[. ]$/.test(name) || RESERVED_NAME.test(name)) {
    throw new Error(`${label}不能作为文件夹名称`);
  }
}

/** 画布 ID（形如 `画布1.json`）转子画布目录名。含路径时取 basename 以防穿越。 */
export function canvasDirectoryName(canvasId: string) {
  const name = canvasId.replace(/\\/g, "/").split("/").pop()?.replace(/\.json$/i, "") ?? "";
  assertDirectoryName(name, "画布 ID");
  return name;
}

function assertNodeId(nodeId: string) {
  assertDirectoryName(nodeId, "节点 ID");
}

/** 子画布资产目录：`资产/<画布名>` */
export function canvasAssetDirectory(canvasId: string) {
  return `${ASSET_ROOT}/${canvasDirectoryName(canvasId)}`;
}

/** 文本节点内容目录：`资产/<画布名>/<nodeId>` */
export function nodeTextDirectory(canvasId: string, nodeId: string) {
  assertNodeId(nodeId);
  return `${canvasAssetDirectory(canvasId)}/${nodeId}`;
}

/** 文本节点内容文件：`资产/<画布名>/<nodeId>/content.md` */
export function nodeTextPath(canvasId: string, nodeId: string) {
  return `${nodeTextDirectory(canvasId, nodeId)}/content.md`;
}

/** 节点媒体目录：`资产/<画布名>/<类型>/<nodeId>` */
export function nodeMediaDirectory(canvasId: string, nodeId: string, kind: MediaKind) {
  assertNodeId(nodeId);
  return `${canvasAssetDirectory(canvasId)}/${MEDIA_DIRECTORY[kind]}/${nodeId}`;
}

/** 从 `资产/<画布名>/...` 或旧版 `assets/<nodeId>/...` 推断媒体类型；无法判定时返回 undefined。 */
export function inferMediaKind(path: string): MediaKind | undefined {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  const index = parts.findIndex(part => part === MEDIA_DIRECTORY.image || part === MEDIA_DIRECTORY.audio || part === MEDIA_DIRECTORY.video);
  if (index < 0) return undefined;
  const name = parts[index]!;
  return name === MEDIA_DIRECTORY.image ? "image" : name === MEDIA_DIRECTORY.audio ? "audio" : "video";
}

/**
 * 判断路径是否位于资产根下（新旧两种），用于画布发现排除与素材清理。
 * 画布发现必须跳过这些目录，否则其中的 .json 会被误判为画布。
 */
export function isAssetPath(path: string) {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.some(part => part === ASSET_ROOT || part.toLowerCase() === LEGACY_ASSET_ROOT);
}

/**
 * 旧版路径 `assets/<nodeId>/<file>` 迁移到新布局的目标路径。
 * 画布名由调用方给出（来自节点所属画布）。
 */
export function migrateLegacyAssetPath(legacyPath: string, canvasId: string) {
  const parts = legacyPath.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts[0]?.toLowerCase() !== LEGACY_ASSET_ROOT) return null;
  const rest = parts.slice(1);
  if (!rest.length) return null;

  // assets/<nodeId>/content.md → 资产/<画布名>/<nodeId>/content.md
  const nodeId = rest[0]!;
  const tail = rest.slice(1);
  if (tail.length === 1 && tail[0]!.toLowerCase() === "content.md") {
    return nodeTextPath(canvasId, nodeId);
  }

  // 其余按扩展名归入媒体目录
  const fileName = rest[rest.length - 1] ?? "";
  const extension = /\.([a-z0-9]{1,10})$/i.exec(fileName)?.[1]?.toLowerCase() ?? "";
  const kind: MediaKind | undefined = ["png", "jpg", "jpeg", "webp", "gif", "avif", "bmp", "svg"].includes(extension)
    ? "image"
    : ["mp3", "wav", "ogg", "flac", "m4a", "aac"].includes(extension)
      ? "audio"
      : ["mp4", "webm", "mov", "mkv", "avi"].includes(extension)
        ? "video"
        : undefined;
  if (!kind) return null;

  // 保留 nodeId 之后的中间层级（如 generation / inpaint / analysis<hash>）
  const middle = rest.slice(1, -1);
  return `${nodeMediaDirectory(canvasId, nodeId, kind)}/${[...middle, fileName].join("/")}`;
}
