import type { MuseAccountRecord, MusePublicAccount, MuseQuotaInfo } from "./types";

const weekSeconds = 7 * 86400;

export class MuseQuotaError extends Error {
  readonly code = "MEDIA_TASK_FAILED";
  readonly status = 422;

  constructor(readonly weeklyVideo: boolean) {
    super(weeklyVideo ? "Muse 本周视频生成次数已用尽，请等待额度重置。" : "当前生成额度不足，请检查对应平台的额度。");
    this.name = "MuseQuotaError";
  }
}

// 根据查询当时的日期解析，不随每次轮询顺延。不同账号的重置日可能不同。
export function weeklyResetAt(quota: MuseQuotaInfo | null): number {
  if (!quota?.checkedAt) return 0;
  const { checkedAt, weeklyReset } = quota;
  const fallback = checkedAt + weekSeconds;
  const text = weeklyReset.trim().replace(/^(?:on|in)\s+/i, "");
  const relative = text.match(/^(?:(\d+)\s*(?:天|days?|d)\s*)?(?:(\d+)\s*(?:小时|小時|hours?|h)\s*)?(?:(\d+)\s*(?:分钟|分鐘|minutes?|m))?(?:后|後)?$/i);
  if (relative) {
    const seconds = Number(relative[1] ?? 0) * 86400 + Number(relative[2] ?? 0) * 3600 + Number(relative[3] ?? 0) * 60;
    return seconds > 0 && seconds <= weekSeconds ? checkedAt + seconds : fallback;
  }
  const date = text.match(/^(?:(\d{4})[年/-])?(\d{1,2})[月/-](\d{1,2})日?(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (!date) return fallback;
  const checked = new Date(checkedAt * 1000);
  const month = Number(date[2]) - 1;
  const year = date[1] ? Number(date[1]) : checked.getFullYear() + Number(checked.getMonth() === 11 && month === 0);
  const reset = new Date(year, month, Number(date[3]), Number(date[4] ?? 0), Number(date[5] ?? 0));
  if (reset.getMonth() !== month || reset.getDate() !== Number(date[3])) return fallback;
  // 当天仍查到满额且平台只给出日期时，暂保留至当天结束。重新查额度可提前更新。
  if (!date[4] && reset.toDateString() === checked.toDateString()) reset.setDate(reset.getDate() + 1);
  const seconds = reset.getTime() / 1000;
  return seconds > checkedAt && seconds <= fallback + 3600 ? seconds : fallback;
}

export function quotaState(account: MuseAccountRecord, now: number): Pick<MusePublicAccount, "quota" | "videoLimit" | "imageLimited"> {
  const { limitedUntil } = account;
  let quota = account.quota;
  if (quota && weeklyResetAt(quota) <= now) {
    // 过期的快照不能代表新一周的用量，也不能把未知余额当作已充值。
    quota = { ...quota, weeklyUsedPct: null, weeklyReset: "", tokenRemaining: undefined };
  }
  const weekly = quota?.weeklyUsedPct === 100 || (limitedUntil?.weeklyVideo ?? 0) > now;
  const noTokens = quota?.tokenRemaining === 0;
  return {
    quota,
    videoLimit: weekly ? "weekly" : noTokens || (limitedUntil?.video ?? 0) > now ? "quota" : null,
    imageLimited: noTokens || (limitedUntil?.image ?? 0) > now,
  };
}
