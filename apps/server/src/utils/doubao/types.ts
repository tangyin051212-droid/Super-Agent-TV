import type { ProviderProgress } from "@toonflow/providers";
import type { LoginPromptSnapshot } from "@/utils/muse/loginPrompt";
import type { MuseProxyConfig, MusePublicProxyConfig } from "@/utils/muse/types";

export type DoubaoPlatform = "doubao" | "dola";

export type DoubaoAccountHealth =
  | "unknown"
  | "healthy"
  | "cooling"
  | "quota_exhausted"
  | "captcha"
  | "logged_out";

export type DoubaoFailureKind = "rate_limit" | "quota" | "captcha" | "logged_out" | "transient";

export type DoubaoAccountRecord = {
  id: string;
  label: string;
  platform: DoubaoPlatform;
  cookies: Record<string, string>;
  cookiesExp: Record<string, number>;
  localStorage: Record<string, string>;
  enabled: boolean;
  health: DoubaoAccountHealth;
  weight: number;
  cooldownUntil: number | null;
  dailyUsed: number;
  dailyResetAt: number;
  consecutiveFailures: number;
  totalCalls: number;
  lastOkAt: number;
  lastCheckedAt: number;
  lastError: string;
  createdAt: number;
  notes: string;
  proxy: MuseProxyConfig | null;
  /** 订阅等级：free = 免费账号；vip = 已开通订阅（可使用 Seedance 2.5 / 2.5 Flash / 2.0 等会员模型）。 */
  subscription: DoubaoSubscription;
  /** 最近一次自动识别到的订阅等级与时间，供设置面板展示。 */
  subscriptionDetectedAt: number;
};

export type DoubaoSubscription = "free" | "vip";

/** 需要订阅才能使用的豆包模型（免费账号会被派给其他任务或直接跳过）。 */
export const doubaoVipModels = ["Seedance 2.5", "Seedance 2.5 Flash", "Seedance 2.0"];

/** 判断模型是否需要订阅账号。 */
export function isDoubaoVipModel(model: string | undefined): boolean {
  if (!model) return false;
  const normalized = model.trim().toLowerCase();
  return doubaoVipModels.some(name => normalized === name.toLowerCase());
}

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
  proxy: MusePublicProxyConfig | null;
  subscription: DoubaoSubscription;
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

export type DoubaoMediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

export type DoubaoGenerateImageParams = {
  model: string;
  prompt: string;
  ratio?: string;
  n?: number;
  images?: DoubaoMediaInput[];
  signal?: AbortSignal;
  onProgress?: (progress: ProviderProgress) => void;
};

export type DoubaoGenerateVideoParams = {
  model: string;
  prompt: string;
  ratio?: string;
  duration?: number;
  resolution?: string;
  images?: DoubaoMediaInput[];
  extra?: string;
  signal?: AbortSignal;
  onProgress?: (progress: ProviderProgress) => void;
  /** 引擎内部回写：主提示词一旦发送成功就置 sent=true，外层禁止换号重提。 */
  attemptState?: { sent: boolean };
};

export type DoubaoGeneratedAsset = {
  mediaType: "image" | "video";
  type: "binary";
  data: Uint8Array;
  mimeType: string;
};
