import { museEssentialCookie, museStore, parseBatchCookieLines, parseCookieInput } from "./accountStore";
import { detectDesktopVisibility } from "./browserSession";
import {
  cancelInteractiveLogin,
  captureInteractiveLoginNow,
  closeHeadlessBrowser,
  detectChromiumExecutable,
  focusInteractiveLoginWindow,
  generateMuseImage,
  generateMuseVideo,
  getInteractiveLoginStatus,
  isHeadlessBrowserRunning,
  queryAccountQuota,
  renewSessionHttp,
  startInteractiveLogin,
  submitInteractiveLoginStep,
  testAccount,
} from "./engine";
import { fetchWithProxy, normalizeProxy } from "./proxyRelay";
import type { MuseKeepaliveAccountResult, MuseKeepaliveState, MuseProxyConfig } from "./types";

const keepaliveIntervalMs = 15 * 60 * 1000;

let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
const keepaliveState: MuseKeepaliveState = {
  running: false,
  lastRunAt: 0,
  lastResults: [],
};

async function verifyImportedAccountBestEffort(accountId: string) {
  const record = await museStore.getAccount(accountId);
  if (!record) return null;
  try {
    await renewSessionHttp(record, {
      wakeVm: true,
      persist: true,
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    // 导入/更新时校验失败不回滚已保存账号，状态与错误信息已由 renewSessionHttp 记录或保持原样
  }
  const latest = await museStore.getAccount(accountId);
  return latest ? museStore.toPublic(latest) : null;
}

export async function getMuseStatus() {
  const [accounts, stats, config, chromium, desktop] = await Promise.all([
    museStore.listPublicAccounts(),
    museStore.getStats(),
    museStore.getConfig(),
    detectChromiumExecutable(),
    detectDesktopVisibility(),
  ]);
  return {
    accounts,
    stats,
    config,
    chromium,
    desktop,
    browserRunning: isHeadlessBrowserRunning(),
    login: getInteractiveLoginStatus(),
    keepalive: { ...keepaliveState },
  };
}

export async function addMuseAccounts(params: {
  rawCookies: string;
  label?: string;
  notes?: string;
  proxy?: unknown;
  batch?: boolean;
}) {
  const proxy = normalizeProxy(params.proxy);
  const raw = params.rawCookies.trim();
  if (!raw) throw Object.assign(new Error("请输入 Cookie 内容"), { status: 400 });

  if (params.batch) {
    const rows = parseBatchCookieLines(raw);
    if (!rows.length) throw Object.assign(new Error("未解析出有效的 Cookie 行，请检查输入格式"), { status: 400 });
    const added = [];
    const failed: Array<{ line: number; reason: string }> = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      if (!row.cookies[museEssentialCookie]) {
        failed.push({ line: i + 1, reason: `缺少核心字段 ${museEssentialCookie}` });
        continue;
      }
      const created = await museStore.addAccount({
        label: row.label || (params.label ? `${params.label} #${i + 1}` : undefined),
        cookies: row.cookies,
        cookiesExp: row.cookiesExp,
        notes: params.notes,
        proxy,
      });
      const verified = await verifyImportedAccountBestEffort(created.id);
      added.push(verified ?? created);
    }
    return { added, failed };
  }

  const parsed = parseCookieInput(raw);
  const created = await museStore.addAccount({
    label: params.label,
    cookies: parsed.cookies,
    cookiesExp: parsed.cookiesExp,
    notes: params.notes,
    proxy,
  });
  const verified = await verifyImportedAccountBestEffort(created.id);
  return { added: [verified ?? created], failed: [] };
}

export async function updateMuseAccount(params: {
  id: string;
  label?: string;
  enabled?: boolean;
  notes?: string;
  rawCookies?: string;
  proxy?: unknown;
  clearProxy?: boolean;
  keepProxyPassword?: boolean;
}) {
  let cookies: Record<string, string> | undefined;
  let cookiesExp: Record<string, number> | undefined;
  if (typeof params.rawCookies === "string" && params.rawCookies.trim()) {
    const parsed = parseCookieInput(params.rawCookies);
    cookies = parsed.cookies;
    cookiesExp = parsed.cookiesExp;
  }
  const updated = await museStore.updateAccount(params.id, {
    label: params.label,
    enabled: params.enabled,
    notes: params.notes,
    cookies,
    cookiesExp,
    proxy: params.proxy,
    clearProxy: params.clearProxy,
    keepProxyPassword: params.keepProxyPassword,
  });
  if (cookies) {
    const verified = await verifyImportedAccountBestEffort(updated.id);
    if (verified) return verified;
  }
  return updated;
}

export async function runMuseKeepalive(options: { accountId?: string; wakeVm?: boolean } = {}): Promise<MuseKeepaliveState> {
  if (keepaliveState.running) return { ...keepaliveState };
  keepaliveState.running = true;
  const results: MuseKeepaliveAccountResult[] = [];

  try {
    const config = await museStore.getConfig();
    const all = await museStore.listAccounts();
    const targets = options.accountId
      ? all.filter(item => item.id === options.accountId)
      : all.filter(item => item.enabled || config.keepaliveDisabledAccounts);

    for (const account of targets) {
      if (museStore.isBusy(account.id)) {
        results.push({ id: account.id, label: account.label, ok: true, skipped: true, reason: "账号正在执行任务，已跳过" });
        continue;
      }
      if (!account.cookies[museEssentialCookie]) {
        results.push({ id: account.id, label: account.label, ok: false, reason: `缺少 ${museEssentialCookie}` });
        continue;
      }
      try {
        const res = await renewSessionHttp(account, { wakeVm: options.wakeVm !== false, persist: true });
        results.push({
          id: account.id,
          label: account.label,
          ok: res.ok,
          vmState: res.vmState,
          rotated: res.rotated,
          reason: res.message,
        });
      } catch (error) {
        results.push({
          id: account.id,
          label: account.label,
          ok: false,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
    keepaliveState.lastRunAt = Date.now();
    keepaliveState.lastResults = results;
    return { ...keepaliveState };
  } finally {
    keepaliveState.running = false;
  }
}

export async function testMuseProxy(params: {
  proxy?: unknown;
  accountId?: string;
  keepProxyPassword?: boolean;
}) {
  let proxy: MuseProxyConfig | null = normalizeProxy(params.proxy);
  let account = params.accountId ? await museStore.getAccount(params.accountId) : null;
  if (account) {
    if (proxy && params.keepProxyPassword && !proxy.password && account.proxy?.password) {
      proxy.password = account.proxy.password;
    } else if (!proxy && params.proxy === undefined) {
      proxy = account.proxy;
    }
  }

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

  let museStatus = 0;
  let museOk = false;
  let museMessage = "";
  try {
    const headers: Record<string, string> = { Accept: "application/json", Origin: "https://muse.ai" };
    if (account?.cookies) {
      const cookieStr = Object.entries(account.cookies).map(([k, v]) => `${k}=${v}`).join("; ");
      if (cookieStr) headers.Cookie = cookieStr;
    }
    const resp = await fetchWithProxy(
      "https://muse.ai/api/session",
      { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(15000) },
      proxy,
    );
    museStatus = resp.status;
    museOk = resp.status === 200 || resp.status === 401;
    museMessage =
      resp.status === 200
        ? "可正常连通 muse.ai 且账号会话有效"
        : resp.status === 401
          ? "网络可连通 muse.ai（当前未登录或会话失效）"
          : resp.status === 403
            ? "被 muse.ai 返回 403（该节点可能受地区限制或风控拦截）"
            : `muse.ai 返回 HTTP ${resp.status}`;
  } catch (error) {
    museMessage = `连接 muse.ai 失败：${error instanceof Error ? error.message : String(error)}`;
  }

  return {
    ok: museOk,
    latencyMs: Date.now() - startedAt,
    egressIp,
    ipError,
    museStatus,
    message: museMessage,
  };
}

export function startMuseKeepalive() {
  if (keepaliveTimer) return;
  keepaliveTimer = setInterval(async () => {
    try {
      const config = await museStore.getConfig();
      if (!config.keepaliveEnabled) return;
      const stats = await museStore.getStats();
      if (stats.total === 0) return;
      await runMuseKeepalive({ wakeVm: true });
    } catch (error) {
      console.warn("[Muse] 定时保活异常：", error);
    }
  }, keepaliveIntervalMs);
}

export async function shutdownMuseRuntime() {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
  await cancelInteractiveLogin().catch(() => {});
  await closeHeadlessBrowser().catch(() => {});
}

export {
  museStore,
  startInteractiveLogin,
  submitInteractiveLoginStep,
  getInteractiveLoginStatus,
  focusInteractiveLoginWindow,
  captureInteractiveLoginNow,
  cancelInteractiveLogin,
  testAccount,
  queryAccountQuota,
  generateMuseImage,
  generateMuseVideo,
};
