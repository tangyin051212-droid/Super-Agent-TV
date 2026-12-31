/**
 * Gemini Web quota parsing primitives.
 *
 * The web UI is the source of truth. This module deliberately parses text only
 * and does not assume a fixed DOM selector, because Gemini changes its UI and
 * localizes labels. The browser engine should pass visible text and optional
 * aria labels here after each account refresh.
 */

export type GeminiQuotaWindow = "fiveHours" | "week";

export interface GeminiQuotaWindowValue {
  window: GeminiQuotaWindow;
  /** Remaining units when the page exposes a numeric count. */
  remaining?: number;
  /** Total units when the page exposes a numeric limit. */
  limit?: number;
  /** Percentage shown by the Gemini usage page. */
  usedPercent?: number;
  /** Human-readable reset text, retained when the UI does not expose a date. */
  resetsIn?: string;
  /** Original matched text for diagnostics and selector adaptation. */
  sourceText: string;
  readAt: string;
}

export interface GeminiQuotaSnapshot {
  fiveHours?: GeminiQuotaWindowValue;
  week?: GeminiQuotaWindowValue;
  readAt: string;
  source: "page-text";
}

function parseNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value.replaceAll(",", ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function findWindow(text: string, window: GeminiQuotaWindow, labels: RegExp, readAt: string): GeminiQuotaWindowValue | undefined {
  const labelMatch = labels.exec(text);
  if (!labelMatch || labelMatch.index === undefined) return undefined;
  const rest = text.slice(labelMatch.index, labelMatch.index + 320);
  const boundary = /\n(?=(?:当前用量|每周限额|weekly|week|weekly limit|用量设置|usage settings))/iu.exec(rest);
  const sourceText = (boundary ? rest.slice(0, boundary.index) : rest).trim();
  const percent = /(?:used|使用|已使用)\s*(?<usedPercent>\d+(?:\.\d+)?)\s*%/iu.exec(sourceText);
  const remainingMatch = /(?:remaining|剩余)\s*(?<remaining>\d[\d,.]*)/iu.exec(sourceText);
  const pairMatch = /(?<remaining>\d[\d,.]*)\s*(?:\/|of|／|之)\s*(?<limit>\d[\d,.]*)/iu.exec(sourceText);
  const reset = /(?:reset(?:s)?|刷新|重置)[^\n]*/iu.exec(sourceText)?.[0]?.trim();
  return {
    window,
    remaining: parseNumber(remainingMatch?.groups?.remaining ?? pairMatch?.groups?.remaining),
    limit: parseNumber(pairMatch?.groups?.limit),
    usedPercent: percent?.groups?.usedPercent ? Number(percent.groups.usedPercent) : undefined,
    resetsIn: reset,
    sourceText,
    readAt,
  };
}

/** Parse localized visible text from the Gemini account/limits surface. */
export function parseGeminiQuotaText(text: string, readAt = new Date().toISOString()): GeminiQuotaSnapshot {
  const normalized = text.replace(/\u00a0/g, " ");
  const fiveHours = findWindow(normalized, "fiveHours", /(?:5\s*(?:hours?|hrs?)|五小时|5小时|当前用量)/i, readAt);
  const week = findWindow(normalized, "week", /(?:week|weekly|周|每周|每周限额)/i, readAt);
  return { fiveHours, week, readAt, source: "page-text" };
}

export function quotaNeedsRefresh(snapshot: GeminiQuotaSnapshot | undefined, now = Date.now()): boolean {
  if (!snapshot) return true;
  const readAt = Date.parse(snapshot.readAt);
  return !Number.isFinite(readAt) || now - readAt >= 5 * 60 * 60 * 1000;
}
