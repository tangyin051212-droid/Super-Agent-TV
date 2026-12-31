import { account, accounts, saveAccount, type ChatGptAccount } from "./accountStore";
import { chatGptError } from "./browser";
import { refreshQuota } from "./engine";
import {
  cleanGptDisplayText,
  deriveCooldown,
  FIVE_HOURS_MS,
  formatDurationFromMs,
  FREE_COOLDOWN_MS,
  isFreePlan,
  normalizeFreeDaily,
  setFreeDailyUsed,
  type ChatGptCooldown,
} from "./quota";

export interface CoolingAccountEntry {
  row: ChatGptAccount;
  until: number;
  reason: string;
}

function hasCredential(row: ChatGptAccount) {
  return Boolean(row.accessToken || row.cookie);
}

function isFreeAccount(row: ChatGptAccount) {
  return isFreePlan(row.identity?.planKind, row.identity?.plan) || (row.identity?.planKind === "unknown" && Boolean(row.quota?.freeDaily));
}

/** 本地即时同步账号的滚动 24h 免费额度与冷却状态，必要时落盘。 */
export function syncLocalCooldown(row: ChatGptAccount, now = Date.now()): ChatGptCooldown | undefined {
  const freeAccount = isFreeAccount(row);
  const nextFreeDaily = freeAccount ? normalizeFreeDaily(row.quota?.freeDaily, now) : undefined;
  const nextQuota = nextFreeDaily ? { ...(row.quota ?? { readAt: now }), freeDaily: nextFreeDaily } : row.quota;
  const cooldown = deriveCooldown(row.identity, nextQuota, { now, previous: row.cooldown, keepPrevious: true });
  const quotaChanged = Boolean(nextFreeDaily) && JSON.stringify(nextFreeDaily) !== JSON.stringify(row.quota?.freeDaily);
  const cooldownChanged = (cooldown?.until ?? 0) !== (row.cooldown?.until ?? 0)
    || (cooldown?.kind ?? "") !== (row.cooldown?.kind ?? "");
  if (quotaChanged || cooldownChanged || (cooldown === undefined && row.cooldown !== undefined)) {
    const saved = saveAccount({
      ...row,
      quota: nextQuota,
      cooldown,
    }).find(item => item.id === row.id);
    return cooldown ?? (saved ? undefined : cooldown);
  }
  return cooldown;
}

export function getPoolCandidates(preferredId?: string) {
  const now = Date.now();
  const ready = accounts().filter(row => row.enabled && row.health === "ready" && hasCredential(row));
  const available: ChatGptAccount[] = [];
  const cooling: CoolingAccountEntry[] = [];

  for (const row of ready) {
    const cooldown = syncLocalCooldown(row, now);
    if (cooldown && cooldown.until > now) cooling.push({ row, until: cooldown.until, reason: cooldown.reason });
    else available.push(row);
  }

  available.sort((left, right) => {
    if (preferredId) {
      if (left.id === preferredId) return -1;
      if (right.id === preferredId) return 1;
    }
    return left.lastUsedAt - right.lastUsedAt;
  });

  return { available, cooling, totalReady: ready.length };
}

export function markAccountQuotaCooldown(id: string, info: { until?: number; text?: string; kindHint?: ChatGptCooldown["kind"] } = {}) {
  const now = Date.now();
  const row = account(id);
  let nextQuota = { ...(row.quota ?? { readAt: now }) };
  let cooldown: ChatGptCooldown;

  if (isFreeAccount(row)) {
    const freeDaily = normalizeFreeDaily(nextQuota.freeDaily, now);
    // 免费号满 4 张后必须走满 24 小时冷却，不使用页面上的短期恢复时间覆盖 24h 规则。
    const provisional = setFreeDailyUsed(freeDaily, freeDaily.limit, undefined, now);
    const until = Math.max(provisional.resetAt, freeDaily.remaining <= 0 ? freeDaily.resetAt : 0);
    nextQuota = {
      ...nextQuota,
      freeDaily: setFreeDailyUsed(freeDaily, freeDaily.limit, until, now),
      imageBlocked: true,
      imageResetAt: until,
      imageRemaining: 0,
      readAt: now,
    };
    cooldown = {
      until: nextQuota.freeDaily?.resetAt ?? until,
      kind: "free",
      reason: "免费版 4 张/24 小时额度已用完",
      setAt: now,
    };
  } else {
    const fiveReset = nextQuota.fiveHours?.resetAt && nextQuota.fiveHours.resetAt > now ? nextQuota.fiveHours.resetAt : undefined;
    const weekReset = info.kindHint === "week" && nextQuota.week?.resetAt && nextQuota.week.resetAt > now ? nextQuota.week.resetAt : undefined;
    const explicitReset = info.until && info.until > now ? info.until : undefined;
    const until = weekReset ?? explicitReset ?? fiveReset ?? (now + FIVE_HOURS_MS);
    nextQuota = {
      ...nextQuota,
      ...(nextQuota.fiveHours || !weekReset
        ? { fiveHours: { ...(nextQuota.fiveHours ?? {}), remainingPercent: 0, usedPercent: 100, resetAt: fiveReset ?? until, resetsIn: formatDurationFromMs((fiveReset ?? until) - now) } }
        : {}),
      imageBlocked: true,
      imageResetAt: until,
      imageRemaining: 0,
      readAt: now,
    };
    cooldown = {
      until,
      kind: info.kindHint ?? "fiveHours",
      reason: info.text ? cleanGptDisplayText(info.text, 80) : "5 小时限额已用完",
      setAt: now,
    };
  }

  const saved = saveAccount({
    ...row,
    quota: nextQuota,
    cooldown,
    lastUsedAt: now,
    checkedAt: now,
    message: `额度已达上限，已进入冷却（约 ${formatDurationFromMs(cooldown.until - now)}恢复）。`,
  });
  void saved;

  // 后台拉取官方精确重置时间校准冷却截止时间（非交互刷新保留冷却期）。
  void refreshQuota(id, true, false).catch(() => undefined);
  return cooldown;
}

export function buildAllLimitError(cooling: CoolingAccountEntry[], lastGptLimitText?: string) {
  const now = Date.now();
  const futureTimes = cooling.map(item => item.until).filter(t => t > now);
  const earliest = futureTimes.length ? Math.min(...futureTimes) : undefined;
  const earliestText = earliest ? `最早约 ${formatDurationFromMs(earliest - now)}恢复` : "请稍后查看额度重置";
  const count = cooling.length || accounts().filter(item => item.enabled && item.health === "ready").length;
  const detail = lastGptLimitText ? `官方提示：${cleanGptDisplayText(lastGptLimitText, 160)}（${earliestText}）` : `全部账号均处于限额冷却中，${earliestText}`;
  const message = `ChatGPT 额度已达上限：全部 ${count} 个可用账号均已达到限额。${detail}`;
  return chatGptError(message, 429, "CHATGPT_ALL_LIMIT");
}

export function buildRefusalError(gptText: string) {
  const clean = cleanGptDisplayText(gptText, 230) || "未说明具体原因";
  return chatGptError(`ChatGPT 拒绝生成：${clean}`, 422, "CHATGPT_REFUSAL");
}
