export type ChatGptPlanKind = "free" | "plus" | "pro" | "team" | "enterprise" | "edu" | "unknown";

export interface ChatGptQuotaWindow {
  remainingPercent?: number;
  usedPercent?: number;
  resetsIn?: string;
  resetAt?: number;
  sourceText?: string;
}

export interface ChatGptFreeDailyQuota {
  limit: number;
  used: number;
  remaining: number;
  dateKey: string;
  resetAt: number;
  /** 24 小时滚动窗口内每次生成的时间戳。 */
  timestamps?: number[];
}

export interface ChatGptCooldown {
  until: number;
  kind: "free" | "fiveHours" | "week" | "rateLimit";
  reason: string;
  setAt: number;
}

export interface ChatGptQuota {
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
}

export interface ParsedQuotaReading {
  fiveHours?: ChatGptQuotaWindow;
  week?: ChatGptQuotaWindow;
  imageCredits?: number;
  freeDaily?: Partial<ChatGptFreeDailyQuota>;
  planHint?: string;
}

export const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
export const FREE_DAILY_IMAGE_LIMIT = 4;
export const FREE_COOLDOWN_MS = 24 * 60 * 60 * 1000;

function clampNumber(value: number, min: number, max: number) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function roundPercent(value: number) {
  return Math.round(clampNumber(value, 0, 100) * 10) / 10;
}

export function todayKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function nextLocalMidnight(date = new Date()): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0).getTime();
}

export function createFreeDaily(now = Date.now()): ChatGptFreeDailyQuota {
  return {
    limit: FREE_DAILY_IMAGE_LIMIT,
    used: 0,
    remaining: FREE_DAILY_IMAGE_LIMIT,
    dateKey: todayKey(new Date(now)),
    resetAt: now + FREE_COOLDOWN_MS,
    timestamps: [],
  };
}

export function setFreeDailyUsed(existing: ChatGptFreeDailyQuota | undefined, usedTarget: number, resetAt: number | undefined, now = Date.now()): ChatGptFreeDailyQuota {
  const limit = FREE_DAILY_IMAGE_LIMIT;
  const target = Math.min(limit, Math.max(0, Math.floor(usedTarget)));
  const expiry = resetAt && resetAt > now ? resetAt : now + FREE_COOLDOWN_MS;
  const timestampBase = expiry - FREE_COOLDOWN_MS;
  const timestamps = Array.from({ length: target }, () => Math.min(now, Math.max(now - FREE_COOLDOWN_MS + 1000, timestampBase)));
  return buildFreeDailyFromTimestamps(limit, timestamps, now);
}

function buildFreeDailyFromTimestamps(limit: number, timestamps: number[], now: number): ChatGptFreeDailyQuota {
  const active = [...timestamps]
    .filter(t => typeof t === "number" && Number.isFinite(t) && t > now - FREE_COOLDOWN_MS)
    .sort((left, right) => left - right);
  const used = active.length;
  const remaining = Math.max(0, limit - used);
  // 每张图片在生成满 24 小时后刷新；cooldown/resetAt 指向下一个可用名额恢复时间。
  const resetAt = active.length ? active[0]! + FREE_COOLDOWN_MS : now + FREE_COOLDOWN_MS;
  return { limit, used, remaining, dateKey: todayKey(new Date(now)), resetAt, timestamps: active };
}

export function normalizeFreeDaily(existing: ChatGptFreeDailyQuota | undefined, now = Date.now()): ChatGptFreeDailyQuota {
  const limit = FREE_DAILY_IMAGE_LIMIT;
  if (Array.isArray(existing?.timestamps)) {
    return buildFreeDailyFromTimestamps(limit, existing.timestamps, now);
  }
  if (existing && existing.used > 0) {
    const legacyUsed = Math.min(limit, Math.floor(existing.used));
    const base = Math.min(now, Math.max(now - FREE_COOLDOWN_MS + 1000, (existing.resetAt || now + FREE_COOLDOWN_MS) - FREE_COOLDOWN_MS));
    return buildFreeDailyFromTimestamps(limit, Array.from({ length: legacyUsed }, () => base), now);
  }
  return createFreeDaily(now);
}

export function consumeFreeDaily(existing: ChatGptFreeDailyQuota | undefined, count = 1, now = Date.now()): ChatGptFreeDailyQuota {
  const current = normalizeFreeDaily(existing, now);
  const add = Math.max(0, Math.floor(count));
  const nextTimestamps = [...(current.timestamps ?? []), ...Array.from({ length: add }, () => now)];
  return buildFreeDailyFromTimestamps(current.limit, nextTimestamps, now);
}

export function classifyPlan(raw?: string | null): { planKind: ChatGptPlanKind; plan: string } {
  const text = (raw ?? "").trim();
  const compact = text.toLowerCase().replace(/[_\s-]+/g, "");
  if (!compact) return { planKind: "unknown", plan: "" };
  if (compact.includes("enterprise")) return { planKind: "enterprise", plan: "Enterprise" };
  if (compact.includes("team") || compact.includes("business")) return { planKind: "team", plan: "Team" };
  if (compact.includes("edu") || compact.includes("education")) return { planKind: "edu", plan: "Edu" };
  if (compact.includes("plus")) return { planKind: "plus", plan: "Plus" };
  if (compact === "pro" || compact.includes("chatgptpro") || compact.includes("proplan") || /(?:^|[^a-z])pro(?:$|[^a-z])/i.test(text)) {
    return { planKind: "pro", plan: "Pro" };
  }
  if (compact.includes("free") || compact.includes("basic") || compact.includes("guest")) {
    return { planKind: "free", plan: "Free" };
  }
  return { planKind: "unknown", plan: text };
}

export function isFreePlan(planKind?: ChatGptPlanKind, plan?: string): boolean {
  if (planKind === "free") return true;
  if (planKind && planKind !== "unknown") return false;
  return classifyPlan(plan).planKind === "free";
}

export function isSubscribedPlan(planKind?: ChatGptPlanKind): boolean {
  return planKind === "plus" || planKind === "pro" || planKind === "team" || planKind === "enterprise" || planKind === "edu";
}

export function isFiveHourQuotaExhausted(quota?: ChatGptQuota): boolean {
  const remaining = quota?.fiveHours?.remainingPercent;
  return typeof remaining === "number" && remaining <= 0;
}

export function isWeekQuotaExhausted(quota?: ChatGptQuota): boolean {
  const remaining = quota?.week?.remainingPercent;
  return typeof remaining === "number" && remaining <= 0;
}

export function isFreeQuotaExhausted(quota?: ChatGptQuota, now = Date.now()): boolean {
  if (!quota?.freeDaily) return false;
  return normalizeFreeDaily(quota.freeDaily, now).remaining <= 0;
}

export function quotaNeedsRefresh(quota: ChatGptQuota | undefined, now = Date.now()): boolean {
  if (!quota || !Number.isFinite(quota.readAt) || quota.readAt <= 0) return true;
  return now - quota.readAt >= FIVE_HOURS_MS;
}

export function formatDurationFromMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "即将重置";
  const totalMinutes = Math.max(1, Math.round(ms / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days} 天`);
  if (hours > 0) parts.push(`${hours} 小时`);
  if (minutes > 0) parts.push(`${minutes} 分钟`);
  return `${parts.join("")}后`;
}

function cleanResetText(raw: string): string | undefined {
  const text = raw
    .replace(/[，。；;,、]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text || text.length > 60) return undefined;
  if (/(?:剩余|已用|remaining|used|%)/i.test(text)) return undefined;
  return text;
}

function parsePercentWindow(section: string, now: number): ChatGptQuotaWindow | undefined {
  const remainingMatch =
    /(?:剩余|剩餘|remaining)\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*%/i.exec(section)
    ?? /(\d{1,3}(?:\.\d+)?)\s*%[^\n]{0,12}?(?:剩余|剩餘|remaining)/i.exec(section);
  const usedMatch =
    /(?:已用|已使用|已消耗|used)\s*[:：]?\s*(\d{1,3}(?:\.\d+)?)\s*%/i.exec(section)
    ?? /(\d{1,3}(?:\.\d+)?)\s*%[^\n]{0,12}?(?:已用|已使用|used)/i.exec(section);

  let remainingPercent = remainingMatch ? roundPercent(Number(remainingMatch[1])) : undefined;
  let usedPercent = usedMatch ? roundPercent(Number(usedMatch[1])) : undefined;
  if (remainingPercent === undefined && usedPercent !== undefined) remainingPercent = roundPercent(100 - usedPercent);
  if (usedPercent === undefined && remainingPercent !== undefined) usedPercent = roundPercent(100 - remainingPercent);

  const resetMatch =
    /(?:将在|将于|重置(?:时间)?(?:于|为)?|resets?(?:\s+in|\s+at)?)\s*[:：]?\s*([^\n]{1,60})/i.exec(section)
    ?? /((?:今天|明天|后天)?\s*\d{1,2}[:：]\d{2}(?:\s*(?:AM|PM))?)/i.exec(section)
    ?? /(\d+\s*(?:天|小时|分鐘|分钟|hours?|days?|minutes?|mins?)\s*(?:后|in)?)/i.exec(section);
  const resetsIn = resetMatch ? cleanResetText(resetMatch[1] ?? "") : undefined;

  if (remainingPercent === undefined && usedPercent === undefined && !resetsIn) return undefined;
  const result: ChatGptQuotaWindow = {};
  if (remainingPercent !== undefined) result.remainingPercent = remainingPercent;
  if (usedPercent !== undefined) result.usedPercent = usedPercent;
  if (resetsIn) result.resetsIn = resetsIn;
  if (resetMatch && /^\d+\s*(?:天|小时|分鐘|分钟|hours?|days?|minutes?|mins?)/i.test(resetsIn ?? "")) {
    const value = Number(/^(\d+)/.exec(resetsIn ?? "")?.[1] ?? 0);
    const unit = /小时|hour/i.test(resetsIn ?? "") ? 60 * 60 * 1000
      : /天|day/i.test(resetsIn ?? "") ? 24 * 60 * 60 * 1000
        : 60 * 1000;
    if (value > 0) result.resetAt = now + value * unit;
  }
  const compact = section.replace(/\s+/g, " ").trim();
  if (compact) result.sourceText = compact.slice(0, 200);
  return result;
}

function extractSection(text: string, label: RegExp, nextBoundary: RegExp): string | undefined {
  const match = label.exec(text);
  if (!match) return undefined;
  const start = match.index + match[0].length;
  const tail = text.slice(start, start + 600);
  const boundary = nextBoundary.exec(tail);
  const section = (boundary && boundary.index > 0 ? tail.slice(0, boundary.index) : tail).trim();
  return section || undefined;
}

function parseFreeDailyFromText(text: string, now: number): { freeDaily?: Partial<ChatGptFreeDailyQuota>; freeHint: boolean } {
  const limitMatch =
    /(?:每天|每日)[^\n]{0,30}?(?:最多|可)?(?:生成)?\s*(\d{1,2})\s*[张次]/i.exec(text)
    ?? /(\d{1,2})\s*[张次][^\n]{0,12}(?:每天|每日)/i.exec(text)
    ?? /(\d{1,2})\s*(?:images?|generations?)\s*(?:per\s*day|\/\s*day)/i.exec(text)
    ?? /(?:daily\s*(?:limit|quota|allowance))[^\n]{0,20}?(\d{1,2})/i.exec(text);
  const usedPair =
    /(?:今日已用|今日已生成|今天已用|used\s+today|daily\s+used)\s*[:：]?\s*(\d{1,2})(?:\s*[张次])?(?:\s*\/\s*(\d{1,2}))?/i.exec(text)
    ?? /(?:已使用|已用|已生成)\s*[:：]?\s*(\d{1,2})\s*[张次](?:\s*\/\s*(\d{1,2}))?/i.exec(text);
  const ratioPair = /(?:每日|每天|今日|daily|today|免费|free|图片|图像|生成)[^\n]{0,24}?(\d{1,2})\s*\/\s*(\d{1,2})\s*[张次]?/i.exec(text);
  const remainingMatch =
    /(?:今日剩余|每日剩余|每天剩余|还可(?:生成)?|还能(?:生成)?)\s*[:：]?\s*(\d{1,2})\s*[张次]?/i.exec(text)
    ?? /(?:daily\s+remaining|remaining\s+(?:images?|generations?)|images?\s+left|generations?\s+(?:left|remaining))\s*[:：]?\s*(\d{1,2})/i.exec(text)
    ?? /(\d{1,2})\s*(?:images?|generations?)\s*(?:left|remaining)/i.exec(text)
    ?? /(?:每天|每日|今日)[^\n]{0,24}?剩余\s*[:：]?\s*(\d{1,2})\s*[张次]/i.exec(text);

  const freeHint = /(?:免费版|免费计划|免费套餐|free\s+plan|chatgpt\s+free|每日\s*4\s*[张次]|每天[^\n]{0,16}4\s*[张次]|\b4\s*(?:images?|generations?)\s*(?:per\s*day|\/\s*day))/i.test(text);
  if (!limitMatch && !usedPair && !ratioPair && !remainingMatch && !freeHint) return { freeHint: false };

  const date = new Date(now);
  const limit = Number(limitMatch?.[1] ?? ratioPair?.[2] ?? FREE_DAILY_IMAGE_LIMIT);
  const usedRaw = usedPair?.[1] ?? ratioPair?.[1];
  const remainingRaw = remainingMatch?.[1];
  const partial: Partial<ChatGptFreeDailyQuota> = {
    limit: clampNumber(Number.isFinite(limit) ? limit : FREE_DAILY_IMAGE_LIMIT, 1, 100),
    dateKey: todayKey(date),
    resetAt: nextLocalMidnight(date),
  };
  if (usedRaw !== undefined && Number.isFinite(Number(usedRaw))) {
    const used = clampNumber(Number(usedRaw), 0, partial.limit!);
    partial.used = used;
    partial.remaining = partial.limit! - used;
  } else if (remainingRaw !== undefined && Number.isFinite(Number(remainingRaw))) {
    const remaining = clampNumber(Number(remainingRaw), 0, partial.limit!);
    partial.remaining = remaining;
    partial.used = partial.limit! - remaining;
  }
  return { freeDaily: partial, freeHint };
}

export function parseChatGptQuotaText(text: string, now = Date.now()): ParsedQuotaReading {
  const normalized = text.replace(/\u00a0/g, " ").replace(/\r\n/g, "\n");
  const result: ParsedQuotaReading = {};

  const fiveHoursSection = extractSection(
    normalized,
    /(?:5\s*(?:小时|小時)|五小时|5[\s-]*hours?|5\s*hrs?)/i,
    /(?:每周|周限额|weekly|每日|每天|daily|免费|图片|图像|额度|credits?)/i,
  );
  const fiveHours = fiveHoursSection ? parsePercentWindow(fiveHoursSection, now) : undefined;
  if (fiveHours) result.fiveHours = fiveHours;

  const weekSection = extractSection(
    normalized,
    /(?:每周(?:限额|用量上限|使用上限)?|周限额|weekly(?:\s+(?:limit|usage))?|7\s*[- ]?day)/i,
    /(?:5\s*(?:小时|小時)|五小时|5[\s-]*hours?|每日|每天|daily|免费|图片|图像|额度|credits?)/i,
  );
  const week = weekSection ? parsePercentWindow(weekSection, now) : undefined;
  if (week) result.week = week;

  const creditsMatch =
    /(?:图片|图像|生图|image)\s*(?:额度|积分|credits?)\s*[:：为]?\s*(\d+)/i.exec(normalized)
    ?? /(?:额度)\s*(?:为|[:：])\s*(\d+)/i.exec(normalized)
    ?? /(?:credits?|image\s+generations?)\s*[:：]\s*(\d+)/i.exec(normalized);
  if (creditsMatch) {
    const value = Number(creditsMatch[1]);
    if (Number.isFinite(value)) result.imageCredits = value;
  }

  const planMatch =
    /(?:当前(?:方案|套餐|订阅|计划)|订阅(?:方案|计划|套餐)|方案|套餐|plan)\s*[:：]?\s*(Free|Plus|Pro|Team|Enterprise|Edu|免费版|免费计划)/i.exec(normalized)
    ?? /\bChatGPT\s+(Free|Plus|Pro|Team|Enterprise)\b/i.exec(normalized);
  if (planMatch) {
    const classified = classifyPlan(planMatch[1]);
    if (classified.planKind !== "unknown") result.planHint = classified.plan;
  }

  const free = parseFreeDailyFromText(normalized, now);
  if (free.freeDaily) result.freeDaily = free.freeDaily;
  if (!result.planHint && free.freeHint) result.planHint = "Free";

  return result;
}

function readNumericField(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function readStringField(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function parseResetAt(value: unknown, now: number): { resetAt?: number; resetsIn?: string } {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value > 1e12 ? value : value > 1e9 ? value * 1000 : now + value * 1000;
    return { resetAt: ms, resetsIn: formatDurationFromMs(ms - now) };
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return { resetAt: parsed, resetsIn: formatDurationFromMs(parsed - now) };
  }
  return {};
}

function detectWindowKind(record: Record<string, unknown>, hintKey: string): "fiveHours" | "week" | undefined {
  const seconds = readNumericField(record, ["window_seconds", "windowSeconds", "limit_window_seconds", "limitWindowSeconds", "duration_seconds"]);
  if (seconds !== undefined) {
    if (seconds >= 4 * 3600 && seconds <= 6 * 3600) return "fiveHours";
    if (seconds >= 6 * 86400 && seconds <= 8 * 86400) return "week";
  }
  const minutes = readNumericField(record, ["window_minutes", "windowMinutes", "limit_window_minutes"]);
  if (minutes !== undefined) {
    if (minutes >= 240 && minutes <= 360) return "fiveHours";
    if (minutes >= 8640 && minutes <= 11520) return "week";
  }
  const windowName = readStringField(record, ["window", "window_type", "windowType", "period", "duration", "name", "feature_name", "featureName"]);
  if (windowName) {
    if (/^(?:5h|5\s*hours?|five[\s_-]*hours?|五小时)$/i.test(windowName) || /\b5\s*hours?\b/i.test(windowName)) return "fiveHours";
    if (/^(?:week|weekly|7d|7\s*days?)$/i.test(windowName) || /\bweekly\b/i.test(windowName)) return "week";
  }
  const lowerKey = hintKey.toLowerCase();
  if (/five|5h|fivehour|5_hour/.test(lowerKey)) return "fiveHours";
  if (/week|7d|seven/.test(lowerKey)) return "week";
  if (lowerKey === "primary") return "fiveHours";
  if (lowerKey === "secondary") return "week";
  return undefined;
}

function parseWindowObject(record: Record<string, unknown>, now: number): ChatGptQuotaWindow | undefined {
  const remainingRaw = readNumericField(record, ["remaining_percent", "remainingPercent", "percent_remaining", "percentRemaining", "remaining_pct", "remainingPct"]);
  const usedRaw = readNumericField(record, ["used_percent", "usedPercent", "percent_used", "percentUsed", "used_pct", "usedPct"]);
  const utilizationRaw = readNumericField(record, ["utilization", "utilization_percent", "utilizationPercent", "usage_ratio", "usageRatio"]);
  const remainingCount = readNumericField(record, ["remaining", "remaining_count", "remainingCount"]);
  const limitCount = readNumericField(record, ["limit", "limit_count", "limitCount", "total", "max"]);

  let remainingPercent: number | undefined;
  let usedPercent: number | undefined;

  if (remainingRaw !== undefined) remainingPercent = roundPercent(remainingRaw);
  if (usedRaw !== undefined) usedPercent = roundPercent(usedRaw);
  if (usedPercent === undefined && utilizationRaw !== undefined) {
    const normalizedUtil = utilizationRaw > 0 && utilizationRaw <= 1 ? utilizationRaw * 100 : utilizationRaw;
    usedPercent = roundPercent(normalizedUtil);
  }
  if (remainingPercent === undefined && remainingCount !== undefined && limitCount !== undefined && limitCount > 0) {
    remainingPercent = roundPercent((remainingCount / limitCount) * 100);
  }
  if (remainingPercent === undefined && usedPercent !== undefined) remainingPercent = roundPercent(100 - usedPercent);
  if (usedPercent === undefined && remainingPercent !== undefined) usedPercent = roundPercent(100 - remainingPercent);

  const resetFromAt = parseResetAt(
    record.reset_at ?? record.resetAt ?? record.resets_at ?? record.resetsAt ?? record.reset_time ?? record.resetTime,
    now,
  );
  const resetSeconds = readNumericField(record, ["resets_in_seconds", "resetsInSeconds", "reset_after_seconds", "resetAfterSeconds", "reset_in_seconds", "resetInSeconds", "resets_in"]);
  const resetFromSeconds = resetSeconds !== undefined && resetSeconds >= 0
    ? { resetAt: now + resetSeconds * 1000, resetsIn: formatDurationFromMs(resetSeconds * 1000) }
    : {};
  const resetAt = resetFromAt.resetAt ?? resetFromSeconds.resetAt;
  const resetsIn = resetFromAt.resetsIn ?? resetFromSeconds.resetsIn ?? readStringField(record, ["resets_in_text", "resetsInText", "reset_text"]);

  if (remainingPercent === undefined && usedPercent === undefined && resetAt === undefined && !resetsIn) return undefined;
  const result: ChatGptQuotaWindow = {};
  if (remainingPercent !== undefined) result.remainingPercent = remainingPercent;
  if (usedPercent !== undefined) result.usedPercent = usedPercent;
  if (resetAt !== undefined) result.resetAt = resetAt;
  if (resetsIn) result.resetsIn = resetsIn;
  return result;
}

function mergeFreeDailyPartial(
  current: Partial<ChatGptFreeDailyQuota> | undefined,
  incoming: Partial<ChatGptFreeDailyQuota>,
  now: number,
): Partial<ChatGptFreeDailyQuota> {
  const date = new Date(now);
  const limit = incoming.limit ?? current?.limit ?? FREE_DAILY_IMAGE_LIMIT;
  const used = incoming.used ?? current?.used;
  const remaining = incoming.remaining ?? current?.remaining;
  const result: Partial<ChatGptFreeDailyQuota> = {
    limit: clampNumber(limit, 1, 100),
    dateKey: todayKey(date),
    resetAt: nextLocalMidnight(date),
  };
  if (used !== undefined) {
    const normalizedUsed = clampNumber(used, 0, result.limit!);
    result.used = normalizedUsed;
    result.remaining = result.limit! - normalizedUsed;
  } else if (remaining !== undefined) {
    const normalizedRemaining = clampNumber(remaining, 0, result.limit!);
    result.remaining = normalizedRemaining;
    result.used = result.limit! - normalizedRemaining;
  }
  return result;
}

function collectQuotaPayload(value: unknown, result: ParsedQuotaReading, now: number, depth = 0, hintKey = ""): void {
  if (depth > 10 || value == null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectQuotaPayload(item, result, now, depth + 1, hintKey);
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;

  for (const key of ["plan_type", "planType", "subscription_plan", "subscriptionPlan", "account_plan", "accountPlan", "plan"]) {
    const raw = record[key];
    if (typeof raw === "string" && raw.trim() && !result.planHint) {
      const classified = classifyPlan(raw);
      if (classified.planKind !== "unknown") result.planHint = classified.plan;
    }
  }

  const credits = readNumericField(record, [
    "image_credits",
    "imageCredits",
    "image_generation_remaining",
    "imageGenerationRemaining",
    "remaining_image_credits",
    "credits",
    "remaining_credits",
  ]);
  if (credits !== undefined && result.imageCredits === undefined) result.imageCredits = credits;
  if (record.credits && typeof record.credits === "object" && !Array.isArray(record.credits)) {
    const balance = readNumericField(record.credits as Record<string, unknown>, ["balance", "remaining"]);
    if (balance !== undefined && result.imageCredits === undefined) result.imageCredits = balance;
  }

  const dailyLimit = readNumericField(record, ["daily_limit", "dailyLimit", "free_daily_limit", "freeDailyLimit", "images_per_day", "imagesPerDay"]);
  const dailyRemaining = readNumericField(record, ["daily_remaining", "dailyRemaining", "free_daily_remaining", "freeDailyRemaining", "remaining_images", "remainingImages"]);
  const dailyUsed = readNumericField(record, ["daily_used", "dailyUsed", "used_today", "usedToday", "images_used_today"]);
  if (dailyLimit !== undefined || dailyRemaining !== undefined || dailyUsed !== undefined) {
    result.freeDaily = mergeFreeDailyPartial(result.freeDaily, { limit: dailyLimit, used: dailyUsed, remaining: dailyRemaining }, now);
  }

  const featureName = readStringField(record, ["feature_name", "featureName", "feature", "name", "scope"]);
  const isImageFeature = Boolean(featureName && /image|img|dall|picture|图片|生图/i.test(featureName));
  const windowKind = detectWindowKind(record, hintKey);
  if (windowKind && !isImageFeature) {
    const parsed = parseWindowObject(record, now);
    if (parsed) {
      if (windowKind === "fiveHours" && !result.fiveHours) result.fiveHours = parsed;
      if (windowKind === "week" && !result.week) result.week = parsed;
    }
  } else if (isImageFeature) {
    const remaining = readNumericField(record, ["remaining", "remaining_count", "remainingCount"]);
    if (remaining !== undefined && result.imageCredits === undefined) result.imageCredits = remaining;
    const limit = readNumericField(record, ["limit", "limit_count", "limitCount"]);
    if (limit !== undefined && limit > 0 && remaining !== undefined) {
      result.freeDaily = mergeFreeDailyPartial(result.freeDaily, { limit, remaining }, now);
    }
  }

  for (const [key, child] of Object.entries(record)) {
    collectQuotaPayload(child, result, now, depth + 1, key);
  }
}

export function parseChatGptQuotaPayload(payload: unknown, now = Date.now()): ParsedQuotaReading {
  const result: ParsedQuotaReading = {};
  collectQuotaPayload(payload, result, now);
  return result;
}

function mergeWindow(textWindow?: ChatGptQuotaWindow, payloadWindow?: ChatGptQuotaWindow): ChatGptQuotaWindow | undefined {
  if (!textWindow && !payloadWindow) return undefined;
  const result: ChatGptQuotaWindow = {
    ...(textWindow ?? {}),
    ...(payloadWindow ?? {}),
  };
  if (result.remainingPercent === undefined && result.usedPercent !== undefined) {
    result.remainingPercent = roundPercent(100 - result.usedPercent);
  }
  if (result.usedPercent === undefined && result.remainingPercent !== undefined) {
    result.usedPercent = roundPercent(100 - result.remainingPercent);
  }
  if (!result.resetsIn && payloadWindow?.resetsIn) result.resetsIn = payloadWindow.resetsIn;
  if (!result.resetsIn && textWindow?.resetsIn) result.resetsIn = textWindow.resetsIn;
  return result;
}

export interface QuotaMergeInput {
  identity?: { plan?: string; planKind?: ChatGptPlanKind };
  previous?: ChatGptQuota;
  text?: ParsedQuotaReading;
  payload?: ParsedQuotaReading;
  now?: number;
}

export function mergeQuotaReading(input: QuotaMergeInput): { quota: ChatGptQuota; planHint?: string } {
  const now = input.now ?? Date.now();
  const text = input.text ?? {};
  const payload = input.payload ?? {};
  const fiveHours = mergeWindow(text.fiveHours, payload.fiveHours);
  const week = mergeWindow(text.week, payload.week);
  const imageCredits = payload.imageCredits ?? text.imageCredits ?? input.previous?.imageCredits;
  const planHint = payload.planHint ?? text.planHint;

  const identityPlanKind = input.identity?.planKind && input.identity.planKind !== "unknown"
    ? input.identity.planKind
    : classifyPlan(input.identity?.plan ?? planHint).planKind;
  const freePlan = isFreePlan(identityPlanKind, input.identity?.plan ?? planHint)
    || (identityPlanKind === "unknown" && text.planHint === "Free");

  const quota: ChatGptQuota = {
    readAt: now,
  };
  if (fiveHours) quota.fiveHours = fiveHours;
  if (week) quota.week = week;
  if (imageCredits !== undefined) quota.imageCredits = imageCredits;

  if (freePlan) {
    const base = normalizeFreeDaily(input.previous?.freeDaily, now);
    const official = { ...(text.freeDaily ?? {}), ...(payload.freeDaily ?? {}) };
    const limit = Math.max(1, Math.floor(official.limit ?? base.limit ?? FREE_DAILY_IMAGE_LIMIT));
    let used = base.used;
    if (official.used !== undefined) used = Math.max(base.used, clampNumber(official.used, 0, limit));
    else if (official.remaining !== undefined) used = Math.max(base.used, clampNumber(limit - official.remaining, 0, limit));
    quota.freeDaily = {
      limit,
      used,
      remaining: limit - used,
      dateKey: todayKey(new Date(now)),
      resetAt: normalizeFreeDaily({ ...base, limit, used, remaining: limit - used }, now).resetAt,
      timestamps: base.timestamps,
    };
  } else if (identityPlanKind === "unknown" && input.previous?.freeDaily && !fiveHours && !week) {
    quota.freeDaily = normalizeFreeDaily(input.previous.freeDaily, now);
  }

  const hasTextData = Boolean(text.fiveHours || text.week || text.imageCredits !== undefined || text.freeDaily);
  const hasPayloadData = Boolean(payload.fiveHours || payload.week || payload.imageCredits !== undefined || payload.freeDaily);
  if (hasTextData && hasPayloadData) quota.source = "page-and-api";
  else if (hasPayloadData) quota.source = "api";
  else if (hasTextData) quota.source = "page";
  else if (input.previous?.source) quota.source = input.previous.source;

  if (!quota.fiveHours && !quota.week && quota.imageCredits === undefined && !quota.freeDaily) {
    quota.note = "用量页面暂未返回可读额度信息";
  }
  return { quota, planHint };
}

export function cleanGptDisplayText(text: string, maxLength = 240): string {
  return text
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/ChatGPT\s*(?:可能会出错|may make mistakes)[\s\S]*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

const quotaTextPatterns: RegExp[] = [
  /额度(?:不足|不够|已不足|已满|已达|已耗尽|已用尽|已用完)|配额(?:不足|已用完|已耗尽)|套餐[^。\n]{0,16}额度不足|更多(?:生成)?额度可用/i,
  /(?:已达到|已达|达到|触及|超出)[^。\n]{0,24}(?:上限|限额)|(?:次数|配额)(?:已)?(?:用完|耗尽)|今日[^。\n]{0,14}(?:上限|限额)|(?:图片|图像|生图)[^。\n]{0,16}(?:额度已|已达|上限)/i,
  /you(?:'ve|’ve| have)?\s+(?:reached|hit|exceeded)\b[^.\n]{0,60}\b(?:limit|quota|cap)\b/i,
  /image\s+generation\s+(?:limit|quota)\s+(?:reached|exceeded)|(?:limit|quota)\s+(?:reached|exceeded|exhausted)\b[^.\n]{0,40}(?:image|generation)|rate\s+limit\s+(?:reached|exceeded)|too\s+many\s+requests|run\s+out\s+of\s+(?:image|credits|generations)/i,
  /(?:请求|操作)过于频繁|请求太频繁/i,
];

export function matchQuotaNoticeText(raw: string | undefined, fromAlert = false): string | undefined {
  const text = (raw ?? "").trim();
  if (!text || text.length > 1200) return undefined;
  for (let index = 0; index < quotaTextPatterns.length; index++) {
    const match = quotaTextPatterns[index]!.exec(text);
    if (match) {
      const start = Math.max(0, match.index - 20);
      const snippet = text.slice(start, Math.min(text.length, match.index + match[0].length + 110));
      return cleanGptDisplayText(snippet, 220) || cleanGptDisplayText(text, 220);
    }
  }
  if (fromAlert && /(?:图片|图像|image|image generation)[^.\n]{0,24}(?:limit|限额|上限)/i.test(text) && /(?:达到|已达|reached|exceeded)/i.test(text)) {
    return cleanGptDisplayText(text, 220);
  }
  return undefined;
}

function activeResetAt(value: number | undefined, now: number): number | undefined {
  return typeof value === "number" && value > now ? value : undefined;
}

export function deriveCooldown(
  identity: { planKind?: ChatGptPlanKind; plan?: string } | undefined,
  quota: ChatGptQuota | undefined,
  options: { now?: number; previous?: ChatGptCooldown; keepPrevious?: boolean } = {},
): ChatGptCooldown | undefined {
  const now = options.now ?? Date.now();
  const free = isFreePlan(identity?.planKind, identity?.plan) || (identity?.planKind === "unknown" && Boolean(quota?.freeDaily));
  if (free) {
    const freeDaily = normalizeFreeDaily(quota?.freeDaily, now);
    const imageReset = activeResetAt(quota?.imageResetAt, now);
    if (freeDaily.remaining <= 0) {
      return { until: freeDaily.resetAt, kind: "free", reason: "免费版 4 张/24 小时额度已用完", setAt: now };
    }
    if (quota?.imageBlocked && imageReset) {
      return { until: imageReset, kind: "free", reason: "官方免费图像额度已用完", setAt: now };
    }
  } else {
    const weekReset = activeResetAt(quota?.week?.resetAt, now);
    if (isWeekQuotaExhausted(quota) && (!quota?.week?.resetAt || weekReset)) {
      return { until: weekReset ?? now + 7 * 24 * 60 * 60 * 1000, kind: "week", reason: "每周限额已用完", setAt: now };
    }
    const fiveReset = activeResetAt(quota?.fiveHours?.resetAt, now);
    if (isFiveHourQuotaExhausted(quota) && (!quota?.fiveHours?.resetAt || fiveReset)) {
      return { until: fiveReset ?? now + FIVE_HOURS_MS, kind: "fiveHours", reason: "5 小时限额已用完", setAt: now };
    }
    const imageReset = activeResetAt(quota?.imageResetAt, now);
    if (quota?.imageBlocked && (!quota.imageResetAt || imageReset)) {
      return { until: imageReset ?? fiveReset ?? now + FIVE_HOURS_MS, kind: "fiveHours", reason: "官方图像生成额度已达上限", setAt: now };
    }
  }
  if (options.keepPrevious && options.previous && options.previous.until > now) {
    return options.previous;
  }
  return undefined;
}
