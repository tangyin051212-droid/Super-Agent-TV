import { resolve } from "node:path";
import { createApp } from "./app";
import config from "../../../electrobun.config";

const startTime = Date.now();
const realPort = Number(process.env.SUPER_AGENT_TV_SERVER_PORT || 3000);
if (!Number.isInteger(realPort) || realPort < 1 || realPort > 65535) throw new Error("SUPER_AGENT_TV_SERVER_PORT 必须是 1–65535 之间的整数");
// 源码位于 apps/server/src，生产构建位于 build/server，均从文件位置定位根目录。
const fromSource = import.meta.path.endsWith(".ts");
const appDirectory = resolve(import.meta.dirname, fromSource ? "../../.." : "../..");
const dataDirectory = process.env.SUPER_AGENT_TV_DATA_DIR ?? resolve(appDirectory, "data");
const { installFatalGuards } = await import("./utils/crashGuard");
installFatalGuards(dataDirectory, config.app.version);
const app = await createApp({
  webRoot: resolve(appDirectory, "build/web"),
  appVersion: config.app.version,
  dataDirectory,
  toolsRoot: resolve(appDirectory, "build/tools"),
  nodesRoot: resolve(appDirectory, "build/nodes"),
  extRoot: resolve(appDirectory, "build/ext"),
  // ACT: 暂不安装内置团队，随团队打包一同恢复。
  // agentsRoot: resolve(appDirectory, "build/agents"),
  skillsRoot: resolve(appDirectory, fromSource ? "packages/skills" : "build/skills"),
  providersRoot: resolve(appDirectory, fromSource ? "packages/providers/builtin" : "build/providers"),
  // ACT: 构建产物按应用版本同步内置插件，补齐旧数据目录缺少的新内置工具；同版本重复构建不会再次同步，需要时改用构建哈希。
  pluginRevision: fromSource ? undefined : config.app.version,
});
const { initializeMcpRuntime, stopMcpRuntime } = await import("./utils/mcp/runtime");
const { startAutomations, stopAutomations } = await import("./agent/runtime/automations");
const { startMobileLinkRuntime, stopMobileLinkRuntime } = await import("./utils/mobileLink");
const { startMultiTenantRuntime, stopMultiTenantRuntime } = await import("./utils/multiTenant");
const { startMuseQuotaTimer } = await import("./utils/muse");
const { scheduleStartupEntitlementRefresh } = await import("./utils/doubao");
const { startGeminiQuotaTimer } = await import("./utils/gemini");
const { startChatGptQuotaTimer } = await import("./utils/chatgpt");
const { stopBackgroundServices } = await import("./utils/backgroundServices");
let stopping = false;
await startMultiTenantRuntime(app);
const server = app.listen(realPort, async (error?: Error) => {
  if (error) { console.error("服务端口监听失败", error); process.exit(1); }
  if (stopping) return;
  await initializeMcpRuntime(app, `http://127.0.0.1:${realPort}`, resolve(appDirectory, fromSource ? "packages/mcp/src/stdio.ts" : "build/mcp/stdio.js"));
  if (stopping) return;
  await startMobileLinkRuntime(app).catch(error => console.error("设备互联启动失败：", error));
  if (stopping) return;
  startAutomations();
  startGeminiQuotaTimer();
  startChatGptQuotaTimer();
  startMuseQuotaTimer();
  scheduleStartupEntitlementRefresh();
  console.log(`[服务启动成功]: http://localhost:${realPort}`);
  console.log(`[启动耗时]: ${(Date.now() - startTime).toFixed(2)}ms`);
});

// 节点媒体生成允许无限时执行直到成功取回：关闭底层 HTTP 请求与连接空闲超时，避免长任务被服务端提前断开。
try {
  const httpServer = server as unknown as {
    requestTimeout?: number; headersTimeout?: number; timeout?: number; keepAliveTimeout?: number; idleTimeout?: number;
  };
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 0;
  httpServer.timeout = 0;
  httpServer.keepAliveTimeout = 0;
  if ("idleTimeout" in httpServer) httpServer.idleTimeout = 0;
} catch (cause) {
  console.warn("[HTTP] 设置请求无超时参数失败：", cause instanceof Error ? cause.message : String(cause));
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  server.close();
  server.closeAllConnections();
  stopMobileLinkRuntime(app);
  await Promise.race([
    Promise.allSettled([stopMcpRuntime(), stopAutomations(), stopMultiTenantRuntime(app), stopBackgroundServices()]),
    Bun.sleep(5000),
  ]);
  process.exit(0);
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
