import type { NextFunction, Request, Response } from "express";
import u from "@/utils";
import { error, success } from "@/lib/responseFormat";

function isForwardedRequest(req: Request) {
  return Object.keys(req.headers).some(name => name === "forwarded" || name === "x-real-ip" || name.startsWith("x-forwarded-"));
}

export function chatgptAccess(req: Request, res: Response, next: NextFunction) {
  res.set("Cache-Control", "no-store");
  if (isForwardedRequest(req)) {
    res.status(403).json(error("不支持通过代理访问 ChatGPT 账号接口", null, 403));
    return;
  }
  if (u.multiTenant.isEnabled() || res.locals.multiTenantWeb === true) {
    res.status(403).json(error("多租户模式下不支持本地 ChatGPT 账号管理", null, 403));
    return;
  }
  if (!u.workspace.isLocalWorkspaceRequest(req)) {
    res.status(403).json(error("请在桌面端或服务器本机管理 ChatGPT 账号", null, 403));
    return;
  }
  next();
}

export async function chatgptSnapshot(res: Response, action: () => unknown) {
  try {
    res.json(success(await action()));
  } catch (cause) {
    const status = (cause as { status?: number } | null)?.status;
    if (!(cause instanceof Error) || !status || status < 400 || status > 599) throw cause;
    res.status(status).json(error(cause.message, null, status));
  }
}
