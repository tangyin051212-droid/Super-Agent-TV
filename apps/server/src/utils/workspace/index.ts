import type { Request } from "express";
import { lstat, mkdir, realpath, stat } from "@super-agent-tv/file";
import { homedir } from "node:os";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import conf from "@/utils/conf";
import { getMobileLinkConfig, isMobileLinkRequest } from "@/utils/mobileLink";
import { getRuntimePlatform } from "@/lib/platform";

export function isLocalHostRequest(req: Request) {
  if (isMobileLinkRequest(req) || req.res?.locals.multiTenantWeb || req.res?.locals.multiTenantUser?.role === "user") return false;
  if (conf.get("settings", {}).multiTenantEnabled === true && req.res?.locals.multiTenantUser?.role !== "admin") return false;
  const localAddress = ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") && req.get("x-super-agent-tv-local-client") !== "0";
  const localHost = ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname);
  return localAddress && localHost;
}

export async function getWorkspaceRoot(req: Request) {
  const user = req.res?.locals.multiTenantUser;
  if (req.res?.locals.multiTenantWeb && !user) throw Object.assign(new Error("请先登录 Super-Agent-TV"), { status: 401 });
  if (user?.role === "user" && !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(user.id)) {
    throw Object.assign(new Error("账号工作区身份无效"), { status: 403 });
  }
  let root = await realpath(dirname(conf.path));
  const parts = user?.role === "user" ? ["multiTenant", "workspaces", user.id] : ["workspaces"];
  for (const part of parts) {
    const path = resolve(root, part);
    try { await mkdir(path, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw Object.assign(new Error("工作区目录必须是普通目录"), { status: 403 });
    const actual = await realpath(path);
    const offset = relative(root, actual);
    if (offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset)) {
      throw Object.assign(new Error("只能访问当前账号的工作区"), { status: 403 });
    }
    root = actual;
  }
  return root;
}

export function isLocalWorkspaceRequest(req: Request) {
  const origin = req.get("origin");
  const localOrigin = `${req.protocol}://${req.get("host")}`;
  const sameOrigin = origin === undefined ? req.get("referer")?.startsWith(`${localOrigin}/`) : origin === localOrigin;
  return isLocalHostRequest(req) && sameOrigin && req.get("x-super-agent-tv-workspace") === "1";
}

export async function resolveWorkspace(req: Request, path: string) {
  if (!isAbsolute(path)) throw Object.assign(new Error("工作目录必须是绝对路径"), { status: 400 });
  const user = req.res?.locals.multiTenantUser;
  if (req.res?.locals.multiTenantWeb && !user) throw Object.assign(new Error("请先登录 Super-Agent-TV"), { status: 401 });
  const userRoot = user?.role === "user" ? await getWorkspaceRoot(req) : null;
  if (userRoot) {
    const offset = relative(userRoot, resolve(path));
    if (offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset)) {
      throw Object.assign(new Error("只能访问当前账号的工作区"), { status: 403 });
    }
  }
  const directory = await realpath(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") throw Object.assign(new Error("工作目录不存在，请重新选择文件夹"), { status: 404 });
    throw err;
  });
  if (!(await stat(directory)).isDirectory()) throw Object.assign(new Error("工作目录不是文件夹，请重新选择"), { status: 404 });
  if (getRuntimePlatform().desktop) {
    // 桌面程序目录会被更新替换且可能只读：macOS 为 .app（bun 位于 Contents/MacOS），其他系统为 bin 的上一级。
    const appRoot = await realpath(resolve(process.execPath, process.platform === "darwin" ? "../../.." : "../.."));
    const offset = relative(appRoot, directory);
    if (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)) {
      throw Object.assign(new Error("不能使用应用安装目录作为工作目录，请选择其他文件夹"), { status: 400 });
    }
  }
  if (user?.role === "admin") return directory;
  if (userRoot) {
    const offset = relative(userRoot, directory);
    if (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)) return directory;
    throw Object.assign(new Error("只能访问当前账号的工作区"), { status: 403 });
  }
  if (getRuntimePlatform().local && isLocalWorkspaceRequest(req)) return directory;

  if (isMobileLinkRequest(req)) {
    for (const root of getMobileLinkConfig().directories) {
      const offset = relative(root, directory);
      if (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)) return directory;
    }
  }

  const root = await realpath(resolve(dirname(conf.path), "workspaces")).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (root) {
    const offset = relative(root, directory);
    if (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset)) return directory;
  }
  throw Object.assign(new Error("服务器部署只能使用服务器工作区"), { status: 403 });
}

export function validateProjectFolderName(rawName: string) {
  const name = rawName.trim();
  if (
    !name
    || name.length > 120
    || name === "."
    || name === ".."
    || /[\\/:*?"<>|\x00-\x1f]/.test(name)
    || /[. ]$/.test(name)
    || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)
  ) {
    throw Object.assign(new Error("项目名称不能包含路径分隔符或非法文件名字符"), { status: 400 });
  }
  return name;
}

function normalizeComparePath(path: string) {
  const resolved = resolve(path);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isSamePath(left: string, right: string) {
  return normalizeComparePath(left) === normalizeComparePath(right);
}

function isPathWithinOrEqual(parent: string, child: string) {
  const offset = relative(normalizeComparePath(parent), normalizeComparePath(child));
  return offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset);
}

async function resolveIfExists(path: string) {
  return realpath(path).catch(() => resolve(path));
}

export type ProjectDeletePolicy = {
  deletable: boolean;
  isWorkspaceRoot: boolean;
  inWorkspaceRoot: boolean;
  reason?: string;
};

export async function getProjectDeletePolicy(directory: string, workspaceRoot: string): Promise<ProjectDeletePolicy> {
  const target = await resolveIfExists(directory);
  const root = await resolveIfExists(workspaceRoot);
  const isWorkspaceRoot = isSamePath(target, root);
  const inWorkspaceRoot = !isWorkspaceRoot && isPathWithinOrEqual(root, target);

  if (isWorkspaceRoot) {
    return { deletable: false, isWorkspaceRoot: true, inWorkspaceRoot: false, reason: "工作区根目录不能删除，仅可从项目列表移除" };
  }

  // 文件系统根目录禁止删除。
  if (dirname(target) === target) {
    return { deletable: false, isWorkspaceRoot: false, inWorkspaceRoot: false, reason: "磁盘根目录不能删除，仅可从项目列表移除" };
  }

  // 受保护目录及其任意祖先目录禁止删除，避免误删应用、数据、仓库或用户主目录。
  const dataRoot = await resolveIfExists(dirname(conf.path));
  const cwdRoot = await resolveIfExists(process.cwd());
  const homeRoot = await resolveIfExists(homedir());
  const protectedRoots = [root, dataRoot, cwdRoot, homeRoot];
  if (getRuntimePlatform().desktop) {
    protectedRoots.push(await resolveIfExists(resolve(process.execPath, process.platform === "darwin" ? "../../.." : "../..")));
  }

  for (const protectedRoot of protectedRoots) {
    if (isSamePath(target, protectedRoot) || isPathWithinOrEqual(target, protectedRoot)) {
      return { deletable: false, isWorkspaceRoot: false, inWorkspaceRoot, reason: "受保护的应用、数据或系统目录不能删除，仅可从项目列表移除" };
    }
  }

  // 应用数据目录内的非工作区子目录（如素材、配置、供应商、多租户数据库等）禁止删除。
  if (!inWorkspaceRoot && isPathWithinOrEqual(dataRoot, target)) {
    return { deletable: false, isWorkspaceRoot: false, inWorkspaceRoot: false, reason: "应用数据目录不能删除，仅可从项目列表移除" };
  }

  // 用户个人常见一级目录本身及其祖先目录禁止删除（其内部新建的项目子文件夹不受此限）。
  const personalFolders = ["Desktop", "Documents", "Downloads", "Pictures", "Videos", "Music", "OneDrive"]
    .map(folder => resolve(homeRoot, folder));
  const usersParent = resolve(homeRoot, "..");
  if (dirname(usersParent) !== usersParent) personalFolders.push(usersParent);

  for (const folder of personalFolders) {
    if (isSamePath(target, folder) || isPathWithinOrEqual(target, folder)) {
      return { deletable: false, isWorkspaceRoot: false, inWorkspaceRoot, reason: "系统目录或常用个人文件夹不能直接删除，仅可从项目列表移除" };
    }
  }

  // 系统程序目录及其任意子目录、祖先目录一律禁止删除。
  const systemFolders = process.platform === "win32"
    ? [
      process.env.SystemRoot || "C:\\Windows",
      process.env.ProgramFiles || "C:\\Program Files",
      process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
      process.env.ProgramData || "C:\\ProgramData",
    ]
    : ["/etc", "/usr", "/var", "/bin", "/sbin", "/lib", "/opt", "/System", "/Applications", "/Library"];

  for (const folder of systemFolders) {
    if (isSamePath(target, folder) || isPathWithinOrEqual(target, folder) || isPathWithinOrEqual(folder, target)) {
      return { deletable: false, isWorkspaceRoot: false, inWorkspaceRoot, reason: "系统目录不能删除，仅可从项目列表移除" };
    }
  }

  return { deletable: true, isWorkspaceRoot: false, inWorkspaceRoot };
}
