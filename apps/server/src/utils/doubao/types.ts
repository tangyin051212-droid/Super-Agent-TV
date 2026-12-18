import type { ProviderProgress } from "@super-agent-tv/providers";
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

export type DoubaoFailureKind =
  | "rate_limit"
  | "quota"
  | "captcha"
  | "logged_out"
  | "subscription_required"
  | "transient";

export type DoubaoSubscription = "free" | "vip";

export type DoubaoSubscriptionTier = "free" | "exp_work" | "std" | "plus" | "pro" | "dola_free";

export type DoubaoQuotaTier = "A" | "B" | "C";

export type DoubaoPoolKind = "image" | "video";

export type DoubaoQuotaPoolState = {
  tier: DoubaoQuotaTier;
  usedPoints: number;
  usedCount: number;
  exhaustedAt: number;
  exhaustedReason: string;
  exhaustedModel: string;
};

export type DoubaoPublicQuotaPoolState = DoubaoQuotaPoolState & {
  bPointThreshold: number;
  bCountThreshold: number;
};

export type DoubaoTierThresholds = {
  image: { points: number; count: number };
  video: { points: number; count: number };
  lowBalance: number | null;
};

export type DoubaoAccountIdentity = {
  loginAccount?: string;
  nickname?: string;
};

export type DoubaoAccountEntitlement = {
  subscriptionTier: DoubaoSubscriptionTier;
  subscriptionSku: string;
  subscriptionLabel: string;
  officialQuotaRemaining: number | null;
  officialQuotaTotal: number | null;
  unlockedModels?: string[];
  detectedAt?: number;
};

export type DoubaoAccountRecord = {
  id: string;
  label: string;
  loginAccount?: string;
  nickname?: string;
  platform: DoubaoPlatform;
  cookies: Record<string, string>;
  cookiesExp: Record<string, number>;
  localStorage: Record<string, string>;
  enabled: boolean;
  health: DoubaoAccountHealth;
  weight: number;
  cooldownUntil: number | null;
  dailyUsed: number;
  usageIds?: string[];
  dailyResetAt: number;
  consecutiveFailures: number;
  totalCalls: number;
  lastOkAt: number;
  lastCheckedAt: number;
  lastError: string;
  createdAt: number;
  notes: string;
  proxy: MuseProxyConfig | null;
  /** 图片池独立 A/B/C 分级与当日消耗统计。 */
  imagePool: DoubaoQuotaPoolState;
  /** 视频池独立 A/B/C 分级与当日消耗统计。 */
  videoPool: DoubaoQuotaPoolState;
  /** 精细订阅档位：free（免费体验）/ std（标准套餐）/ plus（加强套餐）/ pro（高级套餐）/ dola_free（Dola 免费档）；保留 exp_work 兼容旧记录。 */
  subscriptionTier: DoubaoSubscriptionTier;
  /** 官方返回的原始 sku_key。 */
  subscriptionSku: string;
  /** 展示用订阅标签（免费体验 / 标准套餐 / 加强套餐 / 高级套餐 / Dola 免费档）。 */
  subscriptionLabel: string;
  /** 豆包官方剩余额度点（含免费体验与付费套餐；无数据时为 null）。 */
  officialQuotaRemaining: number | null;
  /** 豆包官方总额度点（若接口返回）。 */
  officialQuotaTotal: number | null;
  /** 已检测解锁的模型列表。 */
  unlockedModels: string[];
  /** 运行期检测到无权限（需开通订阅）的锁定模型列表。 */
  lockedModels: string[];
  /** 兼容旧字段：仅 std / plus / pro 派生为 "vip"，其余（含 exp_work / dola_free）一律为 "free"。 */
  subscription: DoubaoSubscription;
  /** 最近一次自动识别到的订阅等级时间（秒）。 */
  subscriptionDetectedAt: number;
};

/** 仅豆包付费订阅套餐（标准/加强/高级）拥有创意会员模型权限；工作体验套餐不解锁 Seedance 2.5 等会员模型。 */
export function isCreativeVipTier(tier: DoubaoSubscriptionTier): boolean {
  return tier === "std" || tier === "plus" || tier === "pro";
}

/** 免费档位包含豆包纯免费、豆包工作体验（免费创作）、Dola 免费档。 */
export function isFreeTier(tier: DoubaoSubscriptionTier): boolean {
  return tier === "free" || tier === "exp_work" || tier === "dola_free";
}

export function getSubscriptionTierLabel(tier: DoubaoSubscriptionTier): string {
  switch (tier) {
    case "pro":
      return "高级套餐";
    case "plus":
      return "加强套餐";
    case "std":
      return "标准套餐";
    case "dola_free":
      return "Dola 免费档";
    case "exp_work":
    case "free":
    default:
      return "免费体验";
  }
}

export function mapSkuToSubscriptionTier(
  skuKey: string | undefined | null,
  platform: DoubaoPlatform = "doubao",
): { tier: DoubaoSubscriptionTier; label: string } {
  if (platform === "dola") {
    return { tier: "dola_free", label: getSubscriptionTierLabel("dola_free") };
  }
  const key = (skuKey ?? "").trim().toLowerCase();
  if (key === "doubao_personal_pro") return { tier: "pro", label: getSubscriptionTierLabel("pro") };
  if (key === "doubao_personal_plus") return { tier: "plus", label: getSubscriptionTierLabel("plus") };
  if (key === "doubao_personal_std") return { tier: "std", label: getSubscriptionTierLabel("std") };
  return { tier: "free", label: getSubscriptionTierLabel("free") };
}

/**
 * 综合豆包线上 `entry/config`、`quota/summary` 或页面文案解析精确订阅档位。
 * 注意：豆包「免费体验」赠送档在接口中也会挂在 `doubao_personal_std` 下，必须优先依据
 * `isGift` / `subsStatus` / 官方展示名判定，避免误判为付费「标准套餐」。
 */
export function resolveDoubaoSubscriptionTier(input: {
  skuKey?: string | null;
  displayName?: string | null;
  subsStatus?: string | null;
  isGift?: boolean | null;
  hasActiveSubscription?: boolean | null;
  platform?: DoubaoPlatform;
}): { tier: DoubaoSubscriptionTier; label: string } {
  const platform = input.platform ?? "doubao";
  if (platform === "dola") {
    return { tier: "dola_free", label: getSubscriptionTierLabel("dola_free") };
  }

  const displayName = (input.displayName ?? "").trim();
  const subsStatus = (input.subsStatus ?? "").trim().toLowerCase();
  const skuKey = (input.skuKey ?? "").trim().toLowerCase();

  if (
    input.isGift === true
    || subsStatus === "free_vip"
    || subsStatus === "free"
    || subsStatus === "non_subscriber"
    || subsStatus === "expired"
    || /免费体验|免费版|免费账号|长期免费|工作体验/.test(displayName)
    || skuKey === "doubao_personal_exp_work"
  ) {
    return { tier: "free", label: getSubscriptionTierLabel("free") };
  }

  if (/高级/.test(displayName) || skuKey === "doubao_personal_pro") {
    return { tier: "pro", label: getSubscriptionTierLabel("pro") };
  }
  if (/加强/.test(displayName) || skuKey === "doubao_personal_plus") {
    return { tier: "plus", label: getSubscriptionTierLabel("plus") };
  }
  if (/标准/.test(displayName) || skuKey === "doubao_personal_std") {
    return { tier: "std", label: getSubscriptionTierLabel("std") };
  }
  if (input.hasActiveSubscription === false || !skuKey) {
    return { tier: "free", label: getSubscriptionTierLabel("free") };
  }
  return mapSkuToSubscriptionTier(skuKey, "doubao");
}

/** 计算下一次北京时间 00:00:00 (Asia/Shanghai, UTC+8) 的毫秒时间戳，不依赖宿主机时区。 */
export function nextBeijingMidnight(nowMs: number = Date.now()): number {
  const u = nowMs + 8 * 3600_000;
  return (Math.floor(u / 86400_000) + 1) * 86400_000 - 8 * 3600_000;
}

export function getTierThresholds(tier: DoubaoSubscriptionTier): DoubaoTierThresholds {
  switch (tier) {
    case "std":
      return { image: { points: 80, count: 40 }, video: { points: 240, count: 12 }, lowBalance: 900 };
    case "plus":
      return { image: { points: 200, count: 100 }, video: { points: 640, count: 30 }, lowBalance: 2400 };
    case "pro":
      return { image: { points: 500, count: 250 }, video: { points: 1600, count: 75 }, lowBalance: 6000 };
    case "dola_free":
      return { image: { points: 12, count: 8 }, video: { points: 20, count: 2 }, lowBalance: null };
    case "exp_work":
    case "free":
    default:
      return { image: { points: 14, count: 10 }, video: { points: 35, count: 4 }, lowBalance: null };
  }
}

export function normalizeDoubaoModelKey(model: string | undefined): string {
  if (!model) return "";
  return model.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

function roundPoints(value: number): number {
  return Math.round(value * 100) / 100;
}

export function calcImageQuotaPoints(platform: DoubaoPlatform, model: string | undefined): number {
  const norm = normalizeDoubaoModelKey(model);
  if (norm.includes("5.0-pro")) return 4;
  if (norm.includes("5.5")) return 2;
  if (norm.includes("5.0-flash")) return 1.5;
  if (norm.includes("4.5")) return 1;
  if (norm.includes("4.0") || norm.includes("3.0")) return 1;
  if (platform === "dola" && norm.includes("pro")) return 4;
  return 1;
}

export function calcVideoQuotaPoints(
  _platform: DoubaoPlatform,
  model: string | undefined,
  durationSec = 5,
  resolution = "720p",
): number {
  const norm = normalizeDoubaoModelKey(model);
  const dur = Math.max(1, Number.isFinite(Number(durationSec)) ? Number(durationSec) : 5);
  const is1080p = /1080/i.test(resolution ?? "");

  let rate = 1;
  if (norm.includes("2.5-flash")) {
    rate = 2;
  } else if (norm.includes("2.5")) {
    rate = is1080p ? 9 : 5;
  } else if (norm.includes("2.0-fast")) {
    rate = 1;
  } else if (norm.includes("2.0-mini")) {
    rate = 0.6;
  } else if (norm.includes("2.0")) {
    rate = 2;
  } else if (norm.includes("1.0")) {
    rate = 0.5;
  }
  return roundPoints(dur * rate);
}

/** 根据模型 ID / 名称与视频时长判断目标平台约束及是否需要豆包创意 VIP 订阅。 */
export function resolveModelPlatformRequirement(
  model: string | undefined,
  durationSec?: number,
): { platform?: DoubaoPlatform; requireVip: boolean } {
  const raw = (model ?? "").trim().toLowerCase();
  const norm = normalizeDoubaoModelKey(model);

  const isExplicitDola =
    norm.endsWith("-dola")
    || norm.includes("-dola-")
    || /·\s*dola/.test(raw)
    || /\(\s*dola\s*\)/.test(raw)
    || raw.includes("dreamina")
    || norm.includes("seedance-1.0");

  if (isExplicitDola) {
    return { platform: "dola", requireVip: false };
  }

  // 豆包 VIP 专属模型（注意：Dola 上的 seedream-5.0-pro-dola 已在上方判为免费 Dola）
  if (
    norm.includes("seedream-5.0-pro")
    || norm.includes("seedance-2.5-flash")
    || norm.includes("seedance-2.5")
    || (norm.includes("seedance-2.0") && !norm.includes("fast") && !norm.includes("mini"))
  ) {
    return { platform: "doubao", requireVip: true };
  }

  // Dola 由带后缀的模型 ID 或 Dreamina 名称显式指定，不跨平台调度同名模型。
  if (
    norm.includes("seedream-5.5")
    || norm.includes("seedream-5.0-flash")
    || norm.includes("seedream-4.5")
    || norm.includes("seedance-2.0-fast")
    || norm.includes("seedance-2.0-mini")
    || (typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 10)
  ) {
    return { platform: "doubao", requireVip: false };
  }

  return { platform: undefined, requireVip: false };
}

/** 需要订阅才能使用的豆包模型（免费账号会被派给其他任务或直接跳过）。 */
export const doubaoVipModels = ["Seedream 5.0 Pro", "Seedance 2.5", "Seedance 2.5 Flash", "Seedance 2.0"];

/** 判断模型是否需要豆包付费订阅账号（Dola 平台始终无需 VIP）。 */
export function isDoubaoVipModel(model: string | undefined, platform?: DoubaoPlatform): boolean {
  if (!model || platform === "dola") return false;
  return resolveModelPlatformRequirement(model).requireVip;
}

export type DoubaoPublicAccount = {
  id: string;
  label: string;
  loginAccount?: string;
  nickname?: string;
  platform: DoubaoPlatform;
  enabled: boolean;
  health: DoubaoAccountHealth;
  available: boolean;
  busy: boolean;
  activeTasks: number;
  taskLimit: number;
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
  proxy: MusePublicProxyConfig | null;
  imagePool: DoubaoPublicQuotaPoolState;
  videoPool: DoubaoPublicQuotaPoolState;
  subscriptionTier: DoubaoSubscriptionTier;
  subscriptionSku: string;
  subscriptionLabel: string;
  officialQuotaRemaining: number | null;
  officialQuotaTotal: number | null;
  unlockedModels: string[];
  subscription: DoubaoSubscription;
  subscriptionDetectedAt: number;
};

export type DoubaoConfig = {
  chromiumPath: string;
  concurrency: number;
  perAccount: number;
  dolaConcurrency: number;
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
  attemptState?: { sent: boolean };
  model: string;
  modelId?: string;
  platform?: DoubaoPlatform;
  prompt: string;
  ratio?: string;
  size?: string;
  n?: number;
  images?: DoubaoMediaInput[];
  signal?: AbortSignal;
  onProgress?: (progress: ProviderProgress) => void;
  saveReceipt?: (data: import("@super-agent-tv/providers").ProviderTaskData) => Promise<void>;
};

export type DoubaoGenerateVideoParams = {
  model: string;
  modelId?: string;
  platform?: DoubaoPlatform;
  prompt: string;
  ratio?: string;
  duration?: number;
  resolution?: string;
  images?: DoubaoMediaInput[];
  extra?: string;
  signal?: AbortSignal;
  onProgress?: (progress: ProviderProgress) => void;
  saveReceipt?: (data: import("@super-agent-tv/providers").ProviderTaskData) => Promise<void>;
  /** 引擎内部回写：一旦开始发送就禁止自动重提。 */
  attemptState?: { sent: boolean };
};

export type DoubaoGeneratedAsset = {
  mediaType: "image" | "video";
  type: "binary";
  data: Uint8Array;
  mimeType: string;
};
