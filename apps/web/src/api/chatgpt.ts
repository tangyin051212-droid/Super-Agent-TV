import http from "@/lib/http";
import type { AccountReadStatus } from "@/lib/accountState";

export type ChatGptPlanKind = "free" | "plus" | "pro" | "team" | "enterprise" | "edu" | "unknown";

export type ChatGptQuotaWindow = {
  remainingPercent?: number;
  usedPercent?: number;
  resetsIn?: string;
  resetAt?: number;
  sourceText?: string;
};

export type ChatGptFreeDailyQuota = {
  limit: number;
  used: number;
  remaining: number;
  dateKey: string;
  resetAt: number;
  timestamps?: number[];
};

export type ChatGptCooldown = {
  until: number;
  kind: "free" | "fiveHours" | "week" | "rateLimit";
  reason: string;
  setAt: number;
};

export type ChatGptQuota = {
  fiveHours?: ChatGptQuotaWindow;
  week?: ChatGptQuotaWindow;
  imageCredits?: number;
  imageBlocked?: boolean;
  imageResetAt?: number;
  imageRemaining?: number;
  rateLimitReached?: boolean;
  freeDaily?: ChatGptFreeDailyQuota;
  readAt: number;
  source?: "page" | "api" | "local" | "page-and-api";
  note?: string;
};

export type ChatGptIdentity = {
  name?: string;
  email?: string;
  avatar?: string;
  plan?: string;
  planKind?: ChatGptPlanKind;
  checkedAt: number;
  /** 最近一次整套资料识别的结果：网络异常与登录过期分开表述。 */
  profileStatus?: AccountReadStatus;
  profileNotice?: string;
};

export type ChatGptHealth = "waiting" | "ready" | "expired" | "unknown";

export type ChatGptAccount = {
  id: string;
  label: string;
  profile: string | null;
  enabled: boolean;
  health: ChatGptHealth;
  identity?: ChatGptIdentity;
  quota?: ChatGptQuota;
  cooldown?: ChatGptCooldown;
  cooldownRemainingText?: string;
  inCooldown?: boolean;
  cookieSaved: boolean;
  cookieCount: number;
  hasAccessToken: boolean;
  proxy?: string;
  checkedAt: number;
  createdAt: number;
  lastUsedAt: number;
  message: string;
};

export type ChatGptStatus = {
  accounts: ChatGptAccount[];
  login: Array<{ accountId: string; active: boolean }>;
};

export function getChatGptStatus() {
  return http<ChatGptStatus>({ method: "GET", url: "/api/chatgpt/status", timeout: 15000 });
}

export function startChatGptLogin(data: { mode?: "login" | "session" | "window" | "account"; accountId?: string; label?: string; proxy?: string } = {}) {
  return http<{ opened: boolean; mode: string; url: string; accountId?: string; message: string }>({
    method: "POST",
    url: "/api/chatgpt/login/start",
    data,
    timeout: 60000,
  });
}

export function captureChatGptLogin(accountId: string) {
  return http<{ account: ChatGptAccount; ready: boolean; url: string }>({
    method: "POST",
    url: "/api/chatgpt/login/capture",
    data: { accountId },
    timeout: 60000,
  });
}

export function focusChatGptLogin(accountId?: string) {
  return http<ChatGptStatus & { focused: boolean }>({
    method: "POST",
    url: "/api/chatgpt/login/focus",
    data: { ...(accountId ? { accountId } : {}) },
    timeout: 20000,
  });
}

export function addChatGptByCookie(data: { cookie: string; label?: string; proxy?: string; accountId?: string }) {
  return http<ChatGptAccount>({ method: "POST", url: "/api/chatgpt/accounts/add", data, timeout: 90000 });
}

export function updateChatGptAccount(data: { accountId: string; label?: string; enabled?: boolean; proxy?: string | null }) {
  return http<ChatGptAccount>({ method: "POST", url: "/api/chatgpt/accounts/update", data, timeout: 20000 });
}

export function refreshChatGptAccount(accountId: string) {
  return http<{ account: ChatGptAccount; ready: boolean; url: string }>({ method: "POST", url: "/api/chatgpt/accounts/refresh", data: { accountId }, timeout: 90000 });
}

export function refreshChatGptQuota(accountId: string, force = true) {
  return http<ChatGptQuota | undefined>({ method: "POST", url: "/api/chatgpt/accounts/quota", data: { accountId, force }, timeout: 90000 });
}

export function closeChatGptLogin(accountId?: string) {
  return http<ChatGptStatus>({
    method: "POST",
    url: "/api/chatgpt/login/close",
    data: accountId ? { accountId } : {},
    timeout: 15000,
  });
}

export function deleteChatGptAccount(accountId: string) {
  return http<{ id: string }>({ method: "DELETE", url: "/api/chatgpt/accounts/delete", data: { accountId }, timeout: 30000 });
}
