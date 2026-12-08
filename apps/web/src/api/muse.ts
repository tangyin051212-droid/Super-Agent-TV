import http from "@/lib/http";

export type MusePublicProxy = {
  server: string;
  username: string;
  hasPassword: boolean;
};

export type MuseQuotaInfo = {
  plan: string;
  weeklyReset: string;
  weeklyUsedPct: number | null;
  extraUsedPct: number | null;
  extraLeft: number | null;
  extraExpires: string;
  rawText: string;
  checkedAt: number;
};

export type MusePublicAccount = {
  id: string;
  label: string;
  enabled: boolean;
  status: "unknown" | "ok" | "error";
  lastError: string;
  lastUsedAt: number;
  lastCheckedAt: number;
  createdAt: number;
  failCount: number;
  totalCalls: number;
  notes: string;
  cookieCount: number;
  cookieKeys: string[];
  hasEssential: boolean;
  cookiesPreview: string;
  expiresAt: number | null;
  expiresSource: "real" | "estimated" | "none";
  proxy: MusePublicProxy | null;
  quota: MuseQuotaInfo | null;
  busy: boolean;
};

export type MuseConfig = {
  chromiumPath: string;
  concurrency: number;
  imageTimeoutSec: number;
  videoTimeoutSec: number;
  keepaliveEnabled: boolean;
  keepaliveDisabledAccounts: boolean;
};

export type MusePoolStats = {
  total: number;
  enabled: number;
  ok: number;
  error: number;
  unknown: number;
  expiringSoon: number;
  expired: number;
  busy: number;
};

export type LoginPromptInput = {
  id: string;
  kind: "text" | "email" | "tel" | "password" | "otp" | "checkbox";
  label: string;
  placeholder: string;
  value: string;
  checked?: boolean;
  required?: boolean;
  maxLength?: number;
};

export type LoginPromptAction = {
  id: string;
  label: string;
  disabled: boolean;
  primary: boolean;
};

export type LoginPromptSnapshot = {
  ready: boolean;
  pageUrl: string;
  heading: string;
  description: string;
  errorMessage: string;
  inputs: LoginPromptInput[];
  actions: LoginPromptAction[];
  qrCodeDataUrl?: string;
  hasCaptcha?: boolean;
  updatedAt: number;
};

export type LoginPromptStepPayload = {
  values?: Record<string, string>;
  checks?: Record<string, boolean>;
  clickActionId?: string;
  clickLabel?: string;
  pressEnter?: boolean;
};

export type MuseInteractiveLoginState = {
  active: boolean;
  sessionId: string;
  status: "idle" | "waiting" | "capturing" | "success" | "cancelled" | "error";
  mode: "add" | "relogin" | "session";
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

export type MuseKeepaliveAccountResult = {
  id: string;
  label: string;
  ok: boolean;
  skipped?: boolean;
  reason?: string;
  vmState?: string;
  rotated?: boolean;
};

export type DesktopVisibilityInfo = {
  visible: boolean;
  windowStation: string;
  desktopName: string;
  launcherScript: string;
};

export type MuseStatusResponse = {
  accounts: MusePublicAccount[];
  stats: MusePoolStats;
  config: MuseConfig;
  chromium: { path: string; source: "configured" | "auto" | "missing" };
  desktop?: DesktopVisibilityInfo;
  browserRunning: boolean;
  login: MuseInteractiveLoginState;
  keepalive: {
    running: boolean;
    lastRunAt: number;
    lastResults: MuseKeepaliveAccountResult[];
  };
};

export type MuseProxyInput =
  | string
  | { server?: string; username?: string; password?: string }
  | null;

export function getMuseStatus() {
  return http<MuseStatusResponse>({ method: "GET", url: "/api/muse/status" });
}

export function saveMuseConfig(config: Partial<MuseConfig>) {
  return http<MuseConfig>({ method: "PUT", url: "/api/muse/config/save", data: config });
}

export function addMuseAccounts(data: {
  rawCookies: string;
  label?: string;
  notes?: string;
  proxy?: MuseProxyInput;
  batch?: boolean;
}) {
  return http<{ added: MusePublicAccount[]; failed: Array<{ line: number; reason: string }> }>({
    method: "POST",
    url: "/api/muse/accounts/add",
    data,
  });
}

export function updateMuseAccount(data: {
  id: string;
  label?: string;
  enabled?: boolean;
  notes?: string;
  rawCookies?: string;
  proxy?: MuseProxyInput;
  clearProxy?: boolean;
  keepProxyPassword?: boolean;
}) {
  return http<MusePublicAccount>({
    method: "PUT",
    url: "/api/muse/accounts/update",
    data,
  });
}

export function deleteMuseAccount(id: string) {
  return http<{ id: string }>({
    method: "DELETE",
    url: "/api/muse/accounts/delete",
    data: { id },
  });
}

export function testMuseAccount(id: string) {
  return http<{ ok: boolean; vmState: string; quota: MuseQuotaInfo | null; message: string }>({
    method: "POST",
    url: "/api/muse/accounts/test",
    data: { id },
    timeout: 120000,
  });
}

export function queryMuseAccountQuota(id: string) {
  return http<MuseQuotaInfo>({
    method: "POST",
    url: "/api/muse/accounts/quota",
    data: { id },
    timeout: 120000,
  });
}

export function testMuseProxy(data: {
  proxy?: MuseProxyInput;
  accountId?: string;
  keepProxyPassword?: boolean;
}) {
  return http<{
    ok: boolean;
    latencyMs: number;
    egressIp: string;
    ipError: string;
    museStatus: number;
    message: string;
  }>({
    method: "POST",
    url: "/api/muse/accounts/proxyTest",
    data,
    timeout: 35000,
  });
}

export function startMuseLogin(data: { label?: string; accountId?: string; mode?: "add" | "relogin" | "session"; proxy?: MuseProxyInput } = {}) {
  return http<MuseInteractiveLoginState>({
    method: "POST",
    url: "/api/muse/login/start",
    data,
    timeout: 30000,
  });
}

export function getMuseLoginStatus() {
  return http<MuseInteractiveLoginState>({
    method: "GET",
    url: "/api/muse/login/status",
  });
}

export function submitMuseLoginStep(data: LoginPromptStepPayload) {
  return http<MuseInteractiveLoginState>({
    method: "POST",
    url: "/api/muse/login/step",
    data,
    timeout: 30000,
  });
}

export function captureMuseLoginNow() {
  return http<MuseInteractiveLoginState>({
    method: "POST",
    url: "/api/muse/login/capture",
    timeout: 30000,
  });
}

export function cancelMuseLogin() {
  return http<MuseInteractiveLoginState>({
    method: "POST",
    url: "/api/muse/login/cancel",
  });
}

export function focusMuseLogin() {
  return http<{ ok: boolean }>({
    method: "POST",
    url: "/api/muse/login/focus",
  });
}

export function runMuseKeepalive(data: { accountId?: string; wakeVm?: boolean } = {}) {
  return http<{
    running: boolean;
    lastRunAt: number;
    lastResults: MuseKeepaliveAccountResult[];
  }>({
    method: "POST",
    url: "/api/muse/keepalive",
    data,
    timeout: 120000,
  });
}
