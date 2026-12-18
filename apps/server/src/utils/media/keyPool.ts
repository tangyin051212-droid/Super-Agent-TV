import { createHash } from "node:crypto";
import type { ProviderKeyLease, ProviderKeyPool } from "@super-agent-tv/providers";

type CooldownEntry = {
  until: number;
  reason: string;
  kind: "exhausted" | "rateLimited" | "unavailable";
};

// ACT: 单进程内存调度池，所有并发图片/视频生成共享在途占用与额度冷却状态；多进程部署需改为共享存储。
const inFlightCounts = new Map<string, number>();
const globalCooldowns = new Map<string, CooldownEntry>();
const scopeCooldowns = new Map<string, CooldownEntry>();

function normalizeKey(raw: string) {
  return raw.trim().replace(/^Bearer\s+/i, "").trim();
}

export function splitApiKeys(value: unknown): string[] {
  if (typeof value !== "string") return [];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const part of value.split(/[\r\n,\s;]+/)) {
    const key = normalizeKey(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

export function keyFingerprint(key: string) {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}

function normalizeOrderedKeys(rawKeys: string[]) {
  const seen = new Set<string>();
  const ordered: { key: string; keyId: string; index: number }[] = [];
  for (const raw of rawKeys) {
    if (typeof raw !== "string") continue;
    for (const key of splitApiKeys(raw)) {
      if (seen.has(key)) continue;
      seen.add(key);
      ordered.push({ key, keyId: keyFingerprint(key), index: ordered.length });
    }
  }
  return ordered;
}

/** 计算到下一个 UTC 零点或本地零点中较早者的毫秒数（最少 10 分钟，最多 12 小时），用于每日配额耗尽后自动恢复。 */
function defaultExhaustedCooldownMs(now = Date.now()) {
  const current = new Date(now);
  const nextLocalMidnight = new Date(current.getFullYear(), current.getMonth(), current.getDate() + 1).getTime();
  const nextUtcMidnight = Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate() + 1);
  const sooner = Math.min(nextLocalMidnight - now, nextUtcMidnight - now);
  return Math.max(10 * 60 * 1000, Math.min(sooner, 12 * 60 * 60 * 1000));
}

function activeCooldown(map: Map<string, CooldownEntry>, mapKey: string, now: number) {
  const entry = map.get(mapKey);
  if (!entry) return undefined;
  if (entry.until <= now) {
    map.delete(mapKey);
    return undefined;
  }
  return entry;
}

export function resetProviderKeyPool(providerId?: string) {
  if (!providerId) {
    globalCooldowns.clear();
    scopeCooldowns.clear();
    return;
  }
  const prefix = `${providerId}:`;
  for (const key of globalCooldowns.keys()) if (key.startsWith(prefix)) globalCooldowns.delete(key);
  for (const key of scopeCooldowns.keys()) if (key.startsWith(prefix)) scopeCooldowns.delete(key);
}

export function createProviderKeyPool(providerId: string): ProviderKeyPool {
  function makeLease(scope: string, item: { key: string; keyId: string; index: number }): ProviderKeyLease {
    const flightKey = `${providerId}:${scope}:${item.keyId}`;
    const globalKey = `${providerId}:${item.keyId}`;
    const scopeKey = `${providerId}:${scope}:${item.keyId}`;
    inFlightCounts.set(flightKey, (inFlightCounts.get(flightKey) ?? 0) + 1);
    let released = false;
    return {
      key: item.key,
      keyId: item.keyId,
      index: item.index,
      release() {
        if (released) return;
        released = true;
        const current = inFlightCounts.get(flightKey) ?? 0;
        if (current <= 1) inFlightCounts.delete(flightKey);
        else inFlightCounts.set(flightKey, current - 1);
      },
      markExhausted(reason = "额度已用尽", cooldownMs?: number) {
        const duration = typeof cooldownMs === "number" && Number.isFinite(cooldownMs) && cooldownMs > 0
          ? cooldownMs
          : defaultExhaustedCooldownMs();
        scopeCooldowns.set(scopeKey, { until: Date.now() + duration, reason, kind: "exhausted" });
      },
      markRateLimited(reason = "请求过于频繁", cooldownMs = 65000) {
        const duration = typeof cooldownMs === "number" && Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : 65000;
        scopeCooldowns.set(scopeKey, { until: Date.now() + duration, reason, kind: "rateLimited" });
      },
      markUnavailable(reason = "API Key 不可用", cooldownMs = 12 * 60 * 60 * 1000) {
        const duration = typeof cooldownMs === "number" && Number.isFinite(cooldownMs) && cooldownMs > 0 ? cooldownMs : 12 * 60 * 60 * 1000;
        globalCooldowns.set(globalKey, { until: Date.now() + duration, reason, kind: "unavailable" });
      },
    };
  }

  return {
    count(keys: string[]) {
      return normalizeOrderedKeys(keys).length;
    },
    acquire(scope: string, keys: string[], excludedKeyIds: string[] = []) {
      const normalizedScope = scope.trim() || "default";
      const ordered = normalizeOrderedKeys(keys);
      if (!ordered.length) return null;
      const excluded = new Set(excludedKeyIds);
      const now = Date.now();
      const healthy = ordered.filter(item => {
        if (excluded.has(item.keyId)) return false;
        if (activeCooldown(globalCooldowns, `${providerId}:${item.keyId}`, now)) return false;
        if (activeCooldown(scopeCooldowns, `${providerId}:${normalizedScope}:${item.keyId}`, now)) return false;
        return true;
      });
      if (!healthy.length) return null;
      // 优先按配置顺序选择当前没有进行中同类任务的空闲密钥（默认第一个高额度 Key 优先；忙碌时同类任务自动切换至下一把空闲 Key）。
      const idle = healthy.find(item => (inFlightCounts.get(`${providerId}:${normalizedScope}:${item.keyId}`) ?? 0) === 0);
      if (idle) return makeLease(normalizedScope, idle);
      // 若所有可用密钥均在执行同类任务，选当前并发数最少且顺序最靠前的一把。
      let chosen = healthy[0]!;
      let minActive = inFlightCounts.get(`${providerId}:${normalizedScope}:${chosen.keyId}`) ?? 0;
      for (let index = 1; index < healthy.length; index++) {
        const candidate = healthy[index]!;
        const active = inFlightCounts.get(`${providerId}:${normalizedScope}:${candidate.keyId}`) ?? 0;
        if (active < minActive) {
          chosen = candidate;
          minActive = active;
        }
      }
      return makeLease(normalizedScope, chosen);
    },
    acquireById(scope: string, keys: string[], keyId: string) {
      const normalizedScope = scope.trim() || "default";
      const matched = normalizeOrderedKeys(keys).find(item => item.keyId === keyId);
      return matched ? makeLease(normalizedScope, matched) : null;
    },
  };
}
