import { detectDesktopVisibility } from "@/utils/muse/browserSession";
import { fetchWithProxy, normalizeProxy } from "@/utils/muse/proxyRelay";
import type { MuseProxyConfig } from "@/utils/muse/types";
import { doubaoStore, platformMeta } from "./accountStore";
import {
  cancelDoubaoInteractiveSession,
  captureDoubaoSessionNow,
  closeDoubaoHeadlessBrowser,
  detectDoubaoChromium,
  fetchDoubaoAccountEntitlement,
  focusDoubaoInteractiveWindow,
  generateDoubaoImage,
  resumeDoubaoImage,
  generateDoubaoMusic,
  generateDoubaoVideo,
  getDoubaoInteractiveStatus,
  isDoubaoHeadlessRunning,
  probeDoubaoAccount,
  refreshDoubaoAccountEntitlement,
  scheduleStartupEntitlementRefresh,
  stopDoubaoEntitlementRefresh,
  setDoubaoAttemptRunnersForTest,
  startDoubaoInteractiveSession,
  submitDoubaoLoginStep,
} from "./engine";
import type { DoubaoPlatform } from "./types";

export async function getDoubaoStatus(platform?: DoubaoPlatform) {
  scheduleStartupEntitlementRefresh();
  const [accounts, stats, config, chromium, desktop] = await Promise.all([
    doubaoStore.listPublicAccounts(),
    doubaoStore.getStats(),
    doubaoStore.getConfig(),
    detectDoubaoChromium(),
    detectDesktopVisibility(),
  ]);
  return {
    accounts,
    stats,
    config,
    chromium,
    desktop,
    browserRunning: isDoubaoHeadlessRunning(),
    login: getDoubaoInteractiveStatus(platform),
  };
}

export async function testDoubaoProxy(params: {
  platform?: DoubaoPlatform;
  proxy?: unknown;
  accountId?: string;
  keepProxyPassword?: boolean;
}) {
  let proxy: MuseProxyConfig | null = normalizeProxy(params.proxy);
  const account = params.accountId ? await doubaoStore.getAccount(params.accountId) : null;
  if (account) {
    if (proxy && params.keepProxyPassword && !proxy.password && account.proxy?.password) {
      proxy.password = account.proxy.password;
    } else if (!proxy && params.proxy === undefined) {
      proxy = account.proxy;
    }
  }

  const platform: DoubaoPlatform = account?.platform ?? (params.platform === "dola" ? "dola" : "doubao");
  const meta = platformMeta(platform);
  const startedAt = Date.now();

  let egressIp = "";
  let ipError = "";
  try {
    const ipResp = await fetchWithProxy("https://api.ipify.org?format=json", { signal: AbortSignal.timeout(12000) }, proxy);
    if (ipResp.ok) {
      const json = (await ipResp.json().catch(() => ({}))) as { ip?: string };
      egressIp = String(json.ip ?? "");
    } else {
      ipError = `HTTP ${ipResp.status}`;
    }
  } catch (error) {
    ipError = error instanceof Error ? error.message : String(error);
  }

  let statusCode = 0;
  let ok = false;
  let message = "";
  try {
    const resp = await fetchWithProxy(
      meta.chatUrl,
      {
        method: "GET",
        redirect: "manual",
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
        },
        signal: AbortSignal.timeout(15000),
      },
      proxy,
    );
    statusCode = resp.status;
    const location = resp.headers.get("location") ?? "";
    if (/region-restricted/i.test(location)) {
      ok = false;
      message = `${meta.label} 提示该节点地区受限（region-restricted），请更换代理地区`;
    } else if (resp.status >= 200 && resp.status < 400) {
      ok = true;
      message = `可正常连通 ${meta.label}（HTTP ${resp.status}）`;
    } else {
      ok = false;
      message = `${meta.label} 返回 HTTP ${resp.status}`;
    }
  } catch (error) {
    message = `连接 ${meta.label} 失败：${error instanceof Error ? error.message : String(error)}`;
  }

  return {
    ok,
    platform,
    latencyMs: Date.now() - startedAt,
    egressIp,
    ipError,
    statusCode,
    message,
  };
}

export async function shutdownDoubaoRuntime() {
  await cancelDoubaoInteractiveSession().catch(() => {});
  await closeDoubaoHeadlessBrowser().catch(() => {});
}

export {
  doubaoStore,
  startDoubaoInteractiveSession,
  getDoubaoInteractiveStatus,
  focusDoubaoInteractiveWindow,
  submitDoubaoLoginStep,
  captureDoubaoSessionNow,
  cancelDoubaoInteractiveSession,
  probeDoubaoAccount,
  fetchDoubaoAccountEntitlement,
  refreshDoubaoAccountEntitlement,
  scheduleStartupEntitlementRefresh,
  stopDoubaoEntitlementRefresh,
  setDoubaoAttemptRunnersForTest,
  generateDoubaoImage,
  resumeDoubaoImage,
  generateDoubaoMusic,
  generateDoubaoVideo,
};

export { cleanupStaleDoubaoWorkers, ensureProfileFree } from "./staleCleanup";
