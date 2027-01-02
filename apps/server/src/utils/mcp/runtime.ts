import { msg, t, translateError } from "@/lib/i18n";
import { messageError } from "@super-agent-tv/i18n/errors";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, writeAtomicSync } from "@super-agent-tv/file";
import { createServer, type Server } from "node:http";
import { dirname, resolve } from "node:path";
import type { Socket } from "node:net";
import type { Express, Request } from "express";
import { isLocalHostRequest } from "@/utils/workspace";
import { getAppOrigin, getMcpSettings } from "@/utils/mcp/control";
import conf from "@/utils/conf";
import { closeMcpServers } from "@/utils/mcp/servers";

type McpListener = {
  server: Server; sockets: Set<Socket>; url: string; port: number; preferredPort: number;
  file: string; instanceId: string; token: string;
};
let runtime: {
  app: Express; appOrigin: string; requestHeaders: Record<string, string>; command: string; entry: string;
  listener?: McpListener; error?: { cause: unknown; keepAddress: boolean };
} | undefined;
let reloadQueue = Promise.resolve();

function removeRuntime(listener?: McpListener) {
  if (!listener) return;
  // ACT: 文件按端口复用；只清理自己的记录，不能删除接替此端口的另一个实例。
  try {
    const saved = JSON.parse(readFileSync(listener.file, "utf8"));
    if (saved.pid === process.pid && saved.instanceId === listener.instanceId) rmSync(listener.file, { force: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("清理 MCP 运行信息失败：", error);
  }
}

function saveRuntime(listener: McpListener, token: string) {
  writeAtomicSync(listener.file, JSON.stringify({ pid: process.pid, instanceId: listener.instanceId, url: listener.url, token }), { mode: 0o600 });
  listener.token = token;
}

async function closeListener(listener?: McpListener) {
  if (!listener) return;
  removeRuntime(listener);
  await new Promise<void>(resolve => {
    const deadline = setTimeout(() => {
      console.warn("等待 MCP 监听关闭超时：", listener.port);
      resolve();
    }, 1500);
    listener.server.close(() => {
      clearTimeout(deadline);
      resolve();
    });
    // Bun 可能保留 SSE 长连接，不能等客户端先断开。
    listener.server.closeAllConnections();
    for (const socket of listener.sockets) socket.destroy();
  });
}

export function initializeMcpRuntime(app: Express, url: string, entry: string, command = process.execPath, requestHeaders: Record<string, string> = {}) {
  const host = { app, appOrigin: new URL(url).origin, entry, command, requestHeaders: { ...requestHeaders } };
  reloadQueue = reloadQueue.catch(() => {}).then(() => {
    if (runtime) Object.assign(runtime, host);
    else runtime = host;
  });
  return reloadMcpRuntime();
}

export function getAppRequestHeaders() {
  return { ...runtime?.requestHeaders };
}

export function stopMcpRuntime() {
  reloadQueue = reloadQueue.catch(() => {}).then(async () => {
    const current = runtime;
    runtime = undefined;
    await Promise.all([closeListener(current?.listener), closeMcpServers()]);
  });
  return reloadQueue;
}

export function reloadMcpRuntime() {
  // ACT: 设置保存和跨进程 watch 共用串行重载，避免同时抢端口；不重启宿主服务。
  reloadQueue = reloadQueue.catch(() => {}).then(async () => {
    const current = runtime;
    if (!current) return;
    const { enabled, token, port: preferredPort } = getMcpSettings();
    const previous = current.listener;
    if (!enabled || token.length < 32) {
      current.listener = undefined;
      current.error = undefined;
      await closeListener(previous);
      return;
    }
    if (previous && previous.token !== token) saveRuntime(previous, token);
    if (previous && previous.preferredPort === preferredPort && !current.error) return;
    const server = createServer((req, res) => {
      // 复用宿主协议和鉴权，但固定端口只暴露 MCP，不开放页面及管理接口。
      if (!/^\/mcp\/?(?:\?|$)/.test(req.url ?? "")) {
        res.writeHead(404).end();
        return;
      }
      current.app(req, res);
    });
    const sockets = new Set<Socket>();
    server.on("connection", socket => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); });
    try {
      // ACT: 单机多开最多尝试 32 个相邻端口；直接 listen，避免探测后端口被抢占。
      for (let port = preferredPort; port <= Math.min(preferredPort + 31, 65535); port++) {
        if (previous && port === previous.port) {
          previous.preferredPort = preferredPort;
          current.error = undefined;
          return;
        }
        try {
          const listening = once(server, "listening");
          server.listen(port, "127.0.0.1");
          await listening;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
          throw error;
        }
        const file = resolve(dirname(conf.path), `mcpRuntime${port}.json`);
        const next = { server, sockets, preferredPort, port, url: `http://127.0.0.1:${port}/mcp`, file, token, instanceId: randomUUID() };
        saveRuntime(next, token);
        current.listener = next;
        current.error = undefined;
        server.unref();
        return closeListener(previous);
      }
      throw messageError(msg`MCP 端口 ${preferredPort}–${Math.min(preferredPort + 31, 65535)} 均已占用，请修改首选端口`);
    } catch (error) {
      server.close();
      for (const socket of sockets) socket.destroy();
      current.error = { cause: error, keepAddress: Boolean(previous) };
      console.error("MCP 端口切换失败：", error);
    }
  });
  return reloadQueue;
}

export function getMcpRuntime() {
  const preferredPort = getMcpSettings().port;
  const listener = runtime?.listener;
  return {
    appOrigin: runtime?.appOrigin,
    endpoint: listener?.url ?? null,
    preferredPort,
    port: listener?.port ?? null,
    error: runtime?.error ? runtime.error.keepAddress
      ? t`MCP 端口切换失败，继续使用原地址：${translateError(runtime.error.cause)}`
      : t`MCP 端口切换失败：${translateError(runtime.error.cause)}` : null,
    stdio: runtime && listener && existsSync(runtime.entry)
      ? { command: runtime.command, args: [runtime.entry, "--runtime", listener.file] }
      : null,
  };
}

// 设置面板和安装提示词必须使用同一个实例的实际端口；远程页面不分发宿主机路径。
export function getClientRuntime(req: Request) {
  const origin = getAppOrigin(req);
  const { endpoint, stdio, preferredPort, port, error } = getMcpRuntime();
  const local = isLocalHostRequest(req) && !Object.keys(req.headers).some(key => key === "forwarded" || key === "x-real-ip" || key.startsWith("x-forwarded-"));
  const settings = getMcpSettings();
  const ready = settings.enabled && settings.token.length >= 32;
  return {
    enabled: settings.enabled, preferredPort, port, error,
    endpoint: local ? endpoint : `${origin}/mcp`,
    httpAvailable: ready && (local ? !!endpoint : origin.startsWith("https://")),
    stdio: local && ready && runtime?.listener && existsSync(runtime.listener.file) ? stdio : null,
  };
}

conf.onDidChange("settings", (next, previous) => {
  if (JSON.stringify(next?.mcp) === JSON.stringify(previous?.mcp)) return;
  void reloadMcpRuntime().catch(error => console.error("重载 MCP 失败：", error));
});

process.once("exit", () => removeRuntime(runtime?.listener));
