import http from "@/lib/http";
import type { AccountReadStatus } from "@/lib/accountState";

export type GeminiQuotaWindow = {
  window: "fiveHours" | "week";
  usedPercent?: number;
  resetsIn?: string;
  sourceText: string;
  readAt: string;
};

export type GeminiAccount = {
  id: string;
  label: string;
  profile: "saved" | null;
  enabled: boolean;
  health: "unlinked" | "waiting" | "ready" | "unknown" | "expired" | "challenge";
  message: string;
  checkedAt: number;
  identity?: {
    name?: string;
    email?: string;
    avatar?: string;
    plan?: string;
    checkedAt: number;
    /** 最近一次整套资料识别的结果：网络异常与登录过期分开表述。 */
    profileStatus?: AccountReadStatus;
    profileNotice?: string;
  };
  quota?: { fiveHours?: GeminiQuotaWindow; week?: GeminiQuotaWindow; readAt: string };
  capabilities?: { videoMinSeconds?: number; videoMaxSeconds?: number; videoReferenceImageCount?: number; videoReferenceVideoCount?: number; imageReferenceCount?: number; checkedAt: number; source: string };
};

export type GeminiStatus = { accounts: GeminiAccount[]; login: Array<{ accountId: string; active: boolean }> };

export function getGeminiStatus() {
  return http<GeminiStatus>({ method: "GET", url: "/api/gemini/status", timeout: 15000 });
}

export function startGeminiLogin(data: { label?: string; accountId?: string; openOnly?: boolean; cookie?: string; forceNew?: boolean } = {}) {
  return http<{ account: GeminiAccount; ready: boolean; url: string }>({ method: "POST", url: "/api/gemini/login/start", data, timeout: 150000 });
}

export function captureGeminiLogin(accountId: string) {
  return http<{ account: GeminiAccount; ready: boolean; url: string }>({ method: "POST", url: "/api/gemini/login/capture", data: { accountId }, timeout: 30000 });
}

export function closeGeminiLogin(accountId?: string) {
  return http<GeminiStatus>({ method: "POST", url: "/api/gemini/login/close", data: accountId ? { accountId } : {}, timeout: 30000 });
}

export function refreshGeminiQuota(accountId: string) {
  return http<GeminiAccount["quota"]>({ method: "POST", url: "/api/gemini/accounts/quota", data: { accountId, force: true }, timeout: 120000 });
}

/** 启用/停用与改名，只改本地账号卡，不动浏览器会话。 */
export function updateGeminiAccount(data: { accountId: string; label?: string; enabled?: boolean }) {
  return http<GeminiAccount>({ method: "POST", url: "/api/gemini/accounts/update", data, timeout: 20000 });
}

/** 重新识别：头像、名称、邮箱、订阅、额度整套重读，失败时保留已识别资料。 */
export function refreshGeminiAccount(accountId: string) {
  return http<GeminiAccount>({ method: "POST", url: "/api/gemini/accounts/refresh", data: { accountId }, timeout: 120000 });
}

export function deleteGeminiAccount(accountId: string) {
  return http<unknown>({ method: "DELETE", url: "/api/gemini/accounts/delete", data: { accountId }, timeout: 30000 });
}
