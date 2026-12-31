import http from "@/lib/http";
import type { AccountReadStatus } from "@/lib/accountState";

export type MusePublicProxy = {
  server: string;
  username: string;
  hasPassword: boolean;
};

export type MuseQuotaInfo = {
  tokenRemaining?: number;
  tokenTotal?: number;
  plan: string;
  weeklyReset: string;
  weeklyUsedPct: number | null;
  extraUsedPct: number | null;
  extraLeft: number | null;
  extraExpires: string;
  checkedAt: number;
};

export type MusePublicAccount = {
  id: string;
  label: string;
  loginAccount?: string;
  nickname?: string;
  avatar?: string;
  subscriptionLabel?: string;
  /** 最近一次整套资料识别的结果：网络异常与登录过期分开表述。 */
  profileStatus?: AccountReadStatus;
  profileNotice?: string;
  tokenRemaining?: number;
  tokenTotal?: number;
  enabled: boolean;
  status: "unknown" | "ok" | "error" | "expired";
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
  expiresSource: "real" | "none";
  proxy: MusePublicProxy | null;
  quota: MuseQuotaInfo | null;
  videoLimit: "weekly" | "quota" | null;
  imageLimited: boolean;
  busy: boolean;
  activeTasks: number;
  taskLimit: number;
};

export type MuseConfig = {
  chromiumPath: string;
  concurrency: number;
  perAccount: number;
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
  loginAccount?: string;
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
  loginAccount?: string;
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

export function queryMuseAccountQuota(id: string) {
  return http<MuseQuotaInfo>({
    method: "POST",
    url: "/api/muse/accounts/quota",
    data: { id },
    timeout: 180000,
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
