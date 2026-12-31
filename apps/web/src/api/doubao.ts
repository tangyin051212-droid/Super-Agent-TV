import http from "@/lib/http";
import type { AccountReadStatus } from "@/lib/accountState";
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

export type DoubaoSubscriptionTier = "free" | "exp_work" | "std" | "plus" | "pro" | "dola_free";

export type DoubaoQuotaTier = "A" | "B" | "C";

export type DoubaoPoolKind = "image" | "video";

export type DoubaoPublicQuotaPoolState = {
  tier: DoubaoQuotaTier;
  usedPoints: number;
  usedCount: number;
  exhaustedAt: number;
  exhaustedReason: string;
  exhaustedModel: string;
  bPointThreshold: number;
  bCountThreshold: number;
};

export type DoubaoPointCostObservation = {
  kind: DoubaoPoolKind;
  model: string;
  durationSec?: number;
  resolution?: string;
  ratio?: string;
  platform?: DoubaoPlatform;
  accountId?: string;
  balanceBefore?: number | null;
  balanceAfter?: number | null;
  points: number;
  source: "official_balance_delta" | "history_average" | "estimated";
  observedAt: number;
};

export type DoubaoPublicAccount = {
  id: string;
  label: string;
  loginAccount?: string;
  nickname?: string;
  avatar?: string;
  /** 最近一次整套资料识别的结果：网络异常与登录过期分开表述。 */
  profileStatus?: AccountReadStatus;
  profileNotice?: string;
  profileCheckedAt?: number;
  platform: DoubaoPlatform;
  enabled: boolean;
  health: DoubaoAccountHealth;
  available: boolean;
  busy: boolean;
  weight: number;
  cooldownRemainingMs: number;
  dailyUsed: number;
  dailyResetAt: number;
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
  imagePool: DoubaoPublicQuotaPoolState;
  videoPool: DoubaoPublicQuotaPoolState;
  subscriptionTier: DoubaoSubscriptionTier;
  subscriptionSku: string;
  subscriptionLabel: string;
  officialQuotaRemaining: number | null;
  officialQuotaTotal: number | null;
  subscriptionQuotaRemaining: number | null;
  subscriptionQuotaTotal: number | null;
  giftQuotaRemaining: number | null;
  giftQuotaTotal: number | null;
  unlockedModels: string[];
  /** 兼容旧字段：仅 std / plus / pro 派生为 "vip"，其余（含 exp_work / dola_free）一律为 "free"。 */
  subscription: "free" | "vip";
  subscriptionDetectedAt: number;
  pointCostHistory: DoubaoPointCostObservation[];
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
  vipCount: number;
  imageTierA: number;
  imageTierB: number;
  imageTierC: number;
  videoTierA: number;
  videoTierB: number;
  videoTierC: number;
};

export type DoubaoInteractiveSessionState = {
  active: boolean;
  sessionId: string;
  status: "idle" | "waiting" | "capturing" | "success" | "cancelled" | "error";
  mode: "add" | "relogin" | "verify" | "session";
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

export function getDoubaoStatus(platform?: DoubaoPlatform) {
  return http<DoubaoStatusResponse>({ method: "GET", url: "/api/doubao/status", params: platform ? { platform } : undefined });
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
    timeout: 180000,
  });
}

export function clearDoubaoAccountCooldown(id: string, pool: "image" | "video" | "all" = "all") {
  return http<DoubaoPublicAccount>({
    method: "POST",
    url: "/api/doubao/accounts/clearCooldown",
    data: { id, pool },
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
  mode?: "add" | "relogin" | "verify" | "session";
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

export function getDoubaoSessionStatus(platform?: DoubaoPlatform) {
  return http<DoubaoInteractiveSessionState>({
    method: "GET",
    url: "/api/doubao/login/status",
    params: platform ? { platform } : undefined,
  });
}

export function submitDoubaoLoginStep(data: LoginPromptStepPayload & { platform?: DoubaoPlatform }) {
  return http<DoubaoInteractiveSessionState>({
    method: "POST",
    url: "/api/doubao/login/step",
    data,
    timeout: 30000,
  });
}

export function captureDoubaoSessionNow(platform?: DoubaoPlatform) {
  return http<DoubaoInteractiveSessionState>({
    method: "POST",
    url: "/api/doubao/login/capture",
    data: platform ? { platform } : {},
    timeout: 30000,
  });
}

export function cancelDoubaoSession(platform?: DoubaoPlatform) {
  return http<DoubaoInteractiveSessionState>({
    method: "POST",
    url: "/api/doubao/login/cancel",
    data: platform ? { platform } : {},
  });
}

export function focusDoubaoSession(platform?: DoubaoPlatform) {
  return http<{ ok: boolean }>({
    method: "POST",
    url: "/api/doubao/login/focus",
    data: platform ? { platform } : {},
  });
}
