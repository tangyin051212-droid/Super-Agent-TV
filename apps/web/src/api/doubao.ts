import http from "@/lib/http";
import type {
  DesktopVisibilityInfo,
  LoginPromptSnapshot,
  LoginPromptStepPayload,
  MuseProxyInput,
  MusePublicProxy,
} from "@/api/muse";

export type DoubaoPlatform = "doubao" | "dola";

export type DoubaoAccountHealth =
  | "unknown"
  | "healthy"
  | "cooling"
  | "quota_exhausted"
  | "captcha"
  | "logged_out";

export type DoubaoPublicAccount = {
  id: string;
  label: string;
  platform: DoubaoPlatform;
  enabled: boolean;
  health: DoubaoAccountHealth;
  available: boolean;
  busy: boolean;
  weight: number;
  cooldownRemainingMs: number;
  dailyUsed: number;
  totalCalls: number;
  consecutiveFailures: number;
  lastOkAt: number;
  lastCheckedAt: number;
  lastError: string;
  createdAt: number;
  notes: string;
  cookieCount: number;
  hasEssential: boolean;
  cookiesPreview: string;
  proxy: MusePublicProxy | null;
  /** 订阅等级：free = 免费账号；vip = 已开通订阅（可使用 Seedance 2.5 / 2.5 Flash / 2.0）。 */
  subscription: "free" | "vip";
  subscriptionDetectedAt: number;
};

export type DoubaoConfig = {
  chromiumPath: string;
  concurrency: number;
  imageTimeoutSec: number;
  videoTimeoutSec: number;
  preferPlatform: "auto" | "doubao" | "dola";
};

export type DoubaoPoolStats = {
  total: number;
  doubaoCount: number;
  dolaCount: number;
  enabled: number;
  healthy: number;
  cooling: number;
  quotaExhausted: number;
  captcha: number;
  loggedOut: number;
  busy: number;
};

export type DoubaoInteractiveSessionState = {
  active: boolean;
  sessionId: string;
  status: "idle" | "waiting" | "capturing" | "success" | "cancelled" | "error";
  mode: "add" | "relogin" | "verify";
  platform: DoubaoPlatform;
  targetAccountId: string | null;
  label: string;
  message: string;
  accountId: string | null;
  startedAt: number;
  updatedAt: number;
  loginUrl?: string;
  currentUrl?: string;
  prompt?: LoginPromptSnapshot | null;
};

export type DoubaoStatusResponse = {
  accounts: DoubaoPublicAccount[];
  stats: DoubaoPoolStats;
  config: DoubaoConfig;
  chromium: { path: string; source: "configured" | "auto" | "missing" };
  desktop?: DesktopVisibilityInfo;
  browserRunning: boolean;
  login: DoubaoInteractiveSessionState;
};

export function getDoubaoStatus() {
  return http<DoubaoStatusResponse>({ method: "GET", url: "/api/doubao/status" });
}

export function saveDoubaoConfig(config: Partial<DoubaoConfig>) {
  return http<DoubaoConfig>({ method: "PUT", url: "/api/doubao/config/save", data: config });
}

export function addDoubaoAccounts(data: {
  platform: DoubaoPlatform;
  rawCookies: string;
  label?: string;
  notes?: string;
  proxy?: MuseProxyInput;
  batch?: boolean;
  localStorage?: Record<string, string>;
}) {
  return http<{ added: DoubaoPublicAccount[]; failed: Array<{ line: number; reason: string }> }>({
    method: "POST",
    url: "/api/doubao/accounts/add",
    data,
  });
}

export function updateDoubaoAccount(data: {
  id: string;
  label?: string;
  enabled?: boolean;
  notes?: string;
  weight?: number;
  subscription?: "free" | "vip";
  rawCookies?: string;
  localStorage?: Record<string, string>;
  proxy?: MuseProxyInput;
  clearProxy?: boolean;
  keepProxyPassword?: boolean;
}) {
  return http<DoubaoPublicAccount>({
    method: "PUT",
    url: "/api/doubao/accounts/update",
    data,
  });
}

export function deleteDoubaoAccount(id: string) {
  return http<{ deleted: boolean }>({
    method: "DELETE",
    url: "/api/doubao/accounts/delete",
    data: { id },
  });
}

export function testDoubaoAccount(id: string) {
  return http<{ ok: boolean; message: string; account: DoubaoPublicAccount | null }>({
    method: "POST",
    url: "/api/doubao/accounts/test",
    data: { id },
    timeout: 90000,
  });
}

export function clearDoubaoAccountCooldown(id: string) {
  return http<DoubaoPublicAccount>({
    method: "POST",
    url: "/api/doubao/accounts/clearCooldown",
    data: { id },
  });
}

export function testDoubaoProxy(data: {
  platform?: DoubaoPlatform;
  proxy?: MuseProxyInput;
  accountId?: string;
  keepProxyPassword?: boolean;
}) {
  return http<{
    ok: boolean;
    platform: DoubaoPlatform;
    latencyMs: number;
    egressIp: string;
    ipError: string;
    statusCode: number;
    message: string;
  }>({
    method: "POST",
    url: "/api/doubao/accounts/proxyTest",
    data,
    timeout: 35000,
  });
}

export function startDoubaoSession(data: {
  platform?: DoubaoPlatform;
  mode?: "add" | "relogin" | "verify";
  accountId?: string;
  label?: string;
  proxy?: MuseProxyInput;
} = {}) {
  return http<DoubaoInteractiveSessionState>({
    method: "POST",
    url: "/api/doubao/login/start",
    data,
    timeout: 30000,
  });
}

export function getDoubaoSessionStatus() {
  return http<DoubaoInteractiveSessionState>({
    method: "GET",
    url: "/api/doubao/login/status",
  });
}

export function submitDoubaoLoginStep(data: LoginPromptStepPayload) {
  return http<DoubaoInteractiveSessionState>({
    method: "POST",
    url: "/api/doubao/login/step",
    data,
    timeout: 30000,
  });
}

export function captureDoubaoSessionNow() {
  return http<DoubaoInteractiveSessionState>({
    method: "POST",
    url: "/api/doubao/login/capture",
    timeout: 30000,
  });
}

export function cancelDoubaoSession() {
  return http<DoubaoInteractiveSessionState>({
    method: "POST",
    url: "/api/doubao/login/cancel",
  });
}

export function focusDoubaoSession() {
  return http<{ ok: boolean }>({
    method: "POST",
    url: "/api/doubao/login/focus",
  });
}
