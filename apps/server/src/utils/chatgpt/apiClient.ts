import { spawnSync } from "node:child_process";
import net from "node:net";
import { account, saveAccount, type ChatGptAccount } from "./accountStore";

export const defaultUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
export const chatGptBaseUrl = "https://chatgpt.com";

type ProxyCandidate = string | undefined;

let cachedProxy: { value: ProxyCandidate[]; expiresAt: number } | undefined;

function parseProxyServerValue(raw: string): string | undefined {
  const text = raw.trim();
  if (!text) return undefined;
  if (text.includes(";")) {
    const parts = text.split(";").map(part => part.trim());
    const httpsPart = parts.find(part => part.toLowerCase().startsWith("https="));
    const chosen = httpsPart ?? parts[0];
    return normalizeProxyUrl(chosen?.replace(/^[^=]+=/, "") ?? "");
  }
  return normalizeProxyUrl(text);
}

function normalizeProxyUrl(value?: string): string | undefined {
  const text = (value ?? "").trim();
  if (!text) return undefined;
  if (/^https?:\/\//i.test(text)) return text;
  if (/^[a-z]+:\/\//i.test(text)) return text;
  return `http://${text}`;
}

function canConnectProxy(proxyUrl: string): Promise<boolean> {
  try {
    const url = new URL(proxyUrl);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    return new Promise(resolve => {
      const socket = net.createConnection({ host: url.hostname, port }, () => {
        socket.destroy();
        resolve(true);
      });
      socket.setTimeout(500);
      socket.on("timeout", () => {
        socket.destroy();
        resolve(false);
      });
      socket.on("error", () => {
        socket.destroy();
        resolve(false);
      });
    });
  } catch {
    return Promise.resolve(false);
  }
}

async function getProxyCandidates(manualProxy?: string): Promise<ProxyCandidate[]> {
  const manual = normalizeProxyUrl(manualProxy);
  if (manual) {
    const ok = await canConnectProxy(manual);
    return ok ? [manual, undefined] : [undefined, manual];
  }
  if (cachedProxy && cachedProxy.expiresAt > Date.now()) {
    const alive: string[] = [];
    for (const item of cachedProxy.value) {
      if (item && await canConnectProxy(item)) alive.push(item);
    }
    return [...alive, undefined];
  }

  const list: string[] = [];
  const envProxy = normalizeProxyUrl(
    process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy,
  );
  if (envProxy) list.push(envProxy);

  if (process.platform === "win32") {
    const result = spawnSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings", "/v", "ProxyServer"], {
      encoding: "utf8",
      timeout: 2500,
      windowsHide: true,
    });
    const stdout = String(result.stdout || "");
    const match = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
    if (match?.[1]) {
      const fromReg = parseProxyServerValue(match[1]);
      if (fromReg) list.push(fromReg);
    }
  }

  // 补充常见本地代理默认端口快速探测，兼容代理未写入系统注册表的情况。
  for (const port of [7890, 7897, 10809, 1080, 65532]) {
    list.push(`http://127.0.0.1:${port}`);
  }

  const reachable: string[] = [];
  for (const item of [...new Set(list)]) {
    if (await canConnectProxy(item)) reachable.push(item);
  }
  const candidates: ProxyCandidate[] = [...reachable, undefined];
  cachedProxy = { value: candidates, expiresAt: Date.now() + 2 * 60 * 1000 };
  return candidates;
}

export async function resolveLiveProxy(manualProxy?: string): Promise<string> {
  const candidates = await getProxyCandidates(manualProxy);
  const alive = candidates.find((item): item is string => Boolean(item));
  return alive || "";
}

export interface ApiFetchOptions extends Omit<RequestInit, "signal"> {
  timeoutMs?: number;
  signal?: AbortSignal;
  proxy?: string;
}

export async function apiFetch(url: string, options: ApiFetchOptions = {}): Promise<Response> {
  const { timeoutMs = 30000, signal, proxy, headers, ...rest } = options;
  const candidates = await getProxyCandidates(proxy);
  const mergedHeaders = new Headers(headers);
  if (!mergedHeaders.has("user-agent")) mergedHeaders.set("user-agent", defaultUserAgent);

  let lastError: unknown;
  for (let index = 0; index < candidates.length; index++) {
    const currentProxy = candidates[index];
    try {
      const response = await fetch(url, {
        ...rest,
        headers: mergedHeaders,
        ...(currentProxy ? { proxy: currentProxy } : {}),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      } as RequestInit);
      if ((response.status === 502 || response.status === 503 || response.status === 504) && index < candidates.length - 1) {
        continue;
      }
      return response;
    } catch (cause) {
      lastError = cause;
    }
  }
  throw Object.assign(
    new Error(`无法连接 ChatGPT（本机代理未开启或网络受限，且直连 ChatGPT 失败）。请先开启你的代理软件（如 FlClash/Clash）或在账号「编辑」中填写正确的代理地址后重试。详情：${lastError instanceof Error ? lastError.message : "连接失败"}`),
    { status: 503 },
  );
}

export function decodeJwtExp(token?: string): number | undefined {
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return undefined;
  try {
    const normalized = parts[1].replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - parts[1].length % 4) % 4);
    const payload = JSON.parse(Buffer.from(normalized, "base64").toString("utf8")) as { exp?: number };
    return typeof payload.exp === "number" ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export function isTokenExpired(token: string, skewMs = 120_000): boolean {
  const exp = decodeJwtExp(token);
  if (!exp) return false;
  return Date.now() + skewMs >= exp;
}

export function headersForAccount(row: ChatGptAccount, extra: Record<string, string> = {}): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "user-agent": row.userAgent || defaultUserAgent,
    "oai-device-id": row.deviceId || crypto.randomUUID(),
    ...extra,
  };
  if (row.accessToken) headers.authorization = `Bearer ${row.accessToken}`;
  if (row.cookie) headers.cookie = row.cookie;
  if (row.accountRemoteId) headers["chatgpt-account-id"] = row.accountRemoteId;
  return headers;
}

export interface SessionJson {
  accessToken?: string;
  expires?: string;
  user?: { name?: string; email?: string; image?: string; picture?: string; id?: string };
  account?: { id?: string; planType?: string; plan_type?: string };
  planType?: string;
}

export async function fetchSessionByCookie(cookie: string, proxy?: string): Promise<SessionJson | undefined> {
  const response = await apiFetch(`${chatGptBaseUrl}/api/auth/session`, {
    proxy,
    headers: { cookie, accept: "application/json", "user-agent": defaultUserAgent },
  });
  if (!response.ok) return undefined;
  const data = await response.json().catch(() => undefined) as SessionJson | undefined;
  if (!data || typeof data.accessToken !== "string" || !data.accessToken) return undefined;
  return data;
}

export async function ensureAccessToken(id: string): Promise<{ row: ChatGptAccount; accessToken: string; session?: SessionJson }> {
  let row = account(id);
  if (row.accessToken && !isTokenExpired(row.accessToken)) {
    return { row, accessToken: row.accessToken };
  }
  if (row.cookie) {
    const session = await fetchSessionByCookie(row.cookie, row.proxy);
    if (session?.accessToken) {
      row = {
        ...row,
        accessToken: session.accessToken,
        tokenExpiresAt: decodeJwtExp(session.accessToken),
        accountRemoteId: session.account?.id ?? row.accountRemoteId,
      };
      saveAccount(row);
      return { row, accessToken: session.accessToken, session };
    }
  }
  if (row.accessToken) {
    // 已过期且无法刷新时，仍返回原 token 让后端返回真实 401，便于给出明确提示。
    return { row, accessToken: row.accessToken };
  }
  throw Object.assign(new Error("ChatGPT 会话凭据缺失或已过期，请重新导入会话 JSON 或 Cookie。"), { status: 401 });
}
