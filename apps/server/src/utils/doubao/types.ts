import type { ProviderProgress, ProviderTaskData } from "@super-agent-tv/providers";
import type { LoginPromptSnapshot } from "@/utils/muse/loginPrompt";
import type { MuseProxyConfig, MusePublicProxyConfig } from "@/utils/muse/types";
import type { AccountReadStatus } from "@/utils/media/errorNotice";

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

/** 本地保存的按模型和参数记录的点数消耗观察值。 */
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

export type DoubaoPublicQuotaPoolState = DoubaoQuotaPoolState & {
  bPointThreshold: number;
  bCountThreshold: number;
};

export type DoubaoTierThresholds = {
  image: { points: number; count: number };
  video: { points: number; count: number };
  lowBalance: number | null;
};

export type DoubaoAccountEntitlement = {
  subscriptionTier: DoubaoSubscriptionTier;
  subscriptionSku: string;
  subscriptionLabel: string;
  officialQuotaRemaining: number | null;
  officialQuotaTotal: number | null;
  /** 套餐内点数余额（官方 quota_blance_usage 中「套餐」剩余/总额）。 */
  subscriptionQuotaRemaining?: number | null;
  subscriptionQuotaTotal?: number | null;
  /** 赠送/活动点数余额（官方 quota_blance_usage 中「赠送」剩余/总额）。 */
  giftQuotaRemaining?: number | null;
  giftQuotaTotal?: number | null;
  unlockedModels?: string[];
  detectedAt?: number;
};

export type DoubaoAccountRecord = {
  id: string;
  label: string;
  loginAccount?: string;
  nickname?: string;
  avatar?: string;
  avatarSource?: string;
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
  /** 图片池独立 A/B/C 分级与当日消耗统计。 */
  imagePool: DoubaoQuotaPoolState;
  /** 视频池独立 A/B/C 分级与当日消耗统计。 */
  videoPool: DoubaoQuotaPoolState;
  /** 精细订阅档位：free / exp_work / std / plus / pro / dola_free。 */
  subscriptionTier: DoubaoSubscriptionTier;
  /** 官方返回的原始 sku_key。 */
  subscriptionSku: string;
  /** 展示用订阅标签（高级套餐 / 加强套餐 / 标准套餐 / 工作体验·免费创作 / 免费账号 / Dola 免费档）。 */
  subscriptionLabel: string;
  /** 豆包付费订阅官方剩余额度点（免费/Dola 为 null）。 */
  officialQuotaRemaining: number | null;
  /** 豆包付费订阅官方总额度点（若接口返回）。 */
  officialQuotaTotal: number | null;
  subscriptionQuotaRemaining: number | null;
  subscriptionQuotaTotal: number | null;
  giftQuotaRemaining: number | null;
  giftQuotaTotal: number | null;
  /** 已检测解锁的模型列表。 */
  unlockedModels: string[];
  /** 运行期检测到无权限（需开通订阅）的锁定模型列表。 */
  lockedModels: string[];
  /** 兼容旧字段：仅 std / plus / pro 派生为 "vip"，其余（含 exp_work / dola_free）一律为 "free"。 */
  subscription: DoubaoSubscription;
  /** 最近一次自动识别到的订阅等级时间（秒）。 */
  subscriptionDetectedAt: number;
  /** 最近一次识别账号资料的结果分类，仅用于界面提示，不参与调度。 */
  profileStatus?: AccountReadStatus;
  /** 识别失败时的用户可读说明（网络连接异常 / 登录已过期）。 */
  profileNotice?: string;
  /** 最近一次整套资料识别完成的时间（秒）。 */
  profileCheckedAt?: number;
  /** 最近 100 次按模型和参数保存的点数消耗记录。 */
  pointCostHistory: DoubaoPointCostObservation[];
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
    case "exp_work":
      return "工作体验·免费创作";
    case "dola_free":
      return "Dola 免费档";
    default:
      return "免费账号";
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
  if (key === "doubao_personal_exp_work") return { tier: "exp_work", label: getSubscriptionTierLabel("exp_work") };
  return { tier: "free", label: getSubscriptionTierLabel("free") };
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

export function doubaoPointCostKey(
  kind: DoubaoPoolKind,
  model: string | undefined,
  durationSec?: number,
  resolution?: string,
): string {
  const normalizedModel = normalizeDoubaoModelKey(model) || "unknown";
  if (kind === "video") {
    const duration = Number.isFinite(Number(durationSec)) ? Math.max(1, Number(durationSec)) : 5;
    return `${kind}:${normalizedModel}:${duration}:${String(resolution || "720p").trim().toLowerCase()}`;
  }
  return `${kind}:${normalizedModel}`;
}

function roundPoints(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * 豆包官方点数估算（仅用于节点展示与本地兜底记录，不阻塞提交、不弹费用确认框）：
 * 豆包官方额度点扣费按底层视频 token / 图片规格折算（保留两位小数），非整数积分。
 * 以下基准校准自豆包官方「订阅与额度管理 → 额度消耗明细」实测流水与火山引擎官方 token 单价比例：
 * - 图片（2K 基准）：Seedream 4.5 实扣 6.00 点/张、5.0 Flash 实扣 9.00 点/张、5.5 实扣 12.00 点/张（参考图复杂编辑实测 12.70）；
 *   火山图片模型官方档：4.0=4.0 点、4.5=6.0 点（1x 基准）、5.0 Flash=9.0 点（1.5x）、5.5=12.0 点（2x）、5.0 Pro=24.0 点（4x）。
 * - 视频（720P 16:9 基准点/秒）：
 *   Seedance 2.0 Mini 实测 4s=212.60、5s=265.20、10s=528.22（≈53.04 点/秒）；
 *   Seedance 2.0 Fast 实测 4s=338.49、15s=1269.32（84.6213 点/秒，4 位小数精度完全线性）；
 *   火山官方 token 单价比例 Mini 7.5 : Fast 15 : Pro(2.0) 30 = 1 : 2 : 4，叠加实测 Mini 53.04 / Fast 84.62（Fast≈1.595×Mini），
 *   推得 2.0 标准版(Pro) ≈ 169.24 点/秒、2.0 Flash ≈ 169.24 点/秒、2.5 ≈ 190.40 点/秒、2.5 Flash ≈ 126.93 点/秒、
 *   2.6 ≈ 253.86 点/秒（2.5 Flash 实测约 23s 扣 3030.13 点 ≈ 131.7 点/秒，2.6 定位高于 2.5）；
 * - 分辨率系数按像素面积比（720P=1，1080P=2.25，4K=9），与官方确认页「清晰度越高扣点越多」一致。
 */
export function calcImageQuotaPoints(
  platform: DoubaoPlatform,
  model: string | undefined,
  size?: string,
): number {
  if (platform === "dola" || (model && normalizeDoubaoModelKey(model).endsWith("-dola"))) return 0;
  const norm = normalizeDoubaoModelKey(model);
  const is4k = /4k|2160/i.test(size ?? "");
  let base = 9;
  if (norm.includes("5.5")) base = 12;
  else if (norm.includes("5.0-pro") || (norm.includes("pro") && !norm.includes("flash"))) base = 24;
  else if (norm.includes("5.0-flash") || norm.includes("flash")) base = 9;
  else if (norm.includes("5.0")) base = 9;
  else if (norm.includes("4.5")) base = 6;
  else if (norm.includes("4.0") || norm.includes("3.0")) base = 4;
  return roundPoints(is4k ? base * 2 : base);
}

export function calcVideoQuotaPoints(
  platform: DoubaoPlatform,
  model: string | undefined,
  durationSec = 5,
  resolution = "720p",
): number {
  if (platform === "dola" || (model && normalizeDoubaoModelKey(model).endsWith("-dola"))) return 0;
  const norm = normalizeDoubaoModelKey(model);
  const dur = Math.max(1, Number.isFinite(Number(durationSec)) ? Number(durationSec) : 5);
  const res = String(resolution ?? "").trim().toLowerCase();
  const resFactor = /4k|2160/.test(res) ? 9 : /1080/.test(res) ? 2.25 : 1;

  let rate720 = 84.6213;
  if (norm.includes("2.0-mini")) {
    rate720 = 53.04;
  } else if (norm.includes("2.6-flash")) {
    rate720 = 126.93;
  } else if (norm.includes("2.6")) {
    rate720 = 253.86;
  } else if (norm.includes("2.5-flash")) {
    rate720 = 126.93;
  } else if (norm.includes("2.5")) {
    rate720 = 190.4;
  } else if (norm.includes("2.0-fast")) {
    rate720 = 84.6213;
  } else if (norm.includes("2.0")) {
    // seedance-2.0（option_key=seedance_v2.0_std，增强/标准 Pro 档）；注意 seedance_v2.0 对应的是 Fast（84.62）
    rate720 = 169.24;
  } else if (norm.includes("1.0")) {
    rate720 = 42.31;
  }
  return roundPoints(dur * rate720 * resFactor);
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

  // 豆包 VIP 专属视频模型（官方 item_conf subs_only_tag = "enhanced"；图片模型官方均无 subs_only_tag 限制）
  if (
    norm.includes("seedance-2.6")
    || norm.includes("seedance-2.5-flash")
    || norm.includes("seedance-2.5")
    || (norm.includes("seedance-2.0") && !norm.includes("fast") && !norm.includes("mini"))
  ) {
    return { platform: "doubao", requireVip: true };
  }

  // 仅豆包支持的免费+VIP模型，或视频时长 > 10s（Dola 最高 10s）
  if (
    norm.includes("seedream-5.5")
    || norm.includes("seedream-5.0-flash")
    || norm.includes("seedream-4.0")
    || norm.includes("seedream-3.0")
    || norm.includes("seedance-2.0-mini")
    || norm.includes("seedance-2.6")
    || norm.includes("seedream-4.5")
    || (typeof durationSec === "number" && Number.isFinite(durationSec) && durationSec > 10)
  ) {
    return { platform: "doubao", requireVip: false };
  }

  return { platform: "doubao", requireVip: false };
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
  avatar?: string;
  avatarSource?: string;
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
  profileStatus?: AccountReadStatus;
  profileNotice?: string;
  profileCheckedAt?: number;
  proxy: MusePublicProxyConfig | null;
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
  subscription: DoubaoSubscription;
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

export type DoubaoMediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

export type DoubaoGenerateImageParams = {
  saveReceipt?: (data: ProviderTaskData) => Promise<void>;
  model: string;
  modelId?: string;
  platform?: DoubaoPlatform;
  prompt: string;
  ratio?: string;
  n?: number;
  images?: DoubaoMediaInput[];
  signal?: AbortSignal;
  onProgress?: (progress: ProviderProgress) => void;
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
  /** 引擎内部回写：主提示词是否已发送（用于日志与诊断，失败后仍允许自动换号继续任务）。 */
  attemptState?: { sent: boolean };
};

export type DoubaoGenerateMusicParams = {
  model?: string;
  modelId?: string;
  platform?: DoubaoPlatform;
  prompt: string;
  signal?: AbortSignal;
  onProgress?: (progress: ProviderProgress) => void;
};

export type DoubaoGeneratedAsset = {
  mediaType: "image" | "video" | "audio";
  type: "binary";
  data: Uint8Array;
  mimeType: string;
};
