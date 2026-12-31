import dns from "node:dns/promises";
import net, { type AddressInfo, type Server, type Socket } from "node:net";
import tls from "node:tls";
import type { MuseProxyConfig, MusePublicProxyConfig } from "./types";

const allowedSchemes = new Set(["http", "https", "socks5", "socks5h"]);

export function normalizeProxy(raw: unknown): MuseProxyConfig | null {
  if (raw == null || raw === "") return null;
  let server = "";
  let username = "";
  let password = "";

  if (typeof raw === "string") {
    server = raw.trim();
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    server = String(record.server ?? "").trim();
    username = String(record.username ?? "").trim();
    password = String(record.password ?? "").trim();
  } else {
    throw Object.assign(new Error("代理配置格式无效"), { status: 400 });
  }

  if (!server) return null;
  if (!server.includes("://")) server = `http://${server}`;

  let parsed: URL;
  try {
    parsed = new URL(server);
  } catch {
    throw Object.assign(new Error("代理地址格式无效，例如 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"), { status: 400 });
  }

  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  if (!allowedSchemes.has(scheme)) {
    throw Object.assign(new Error(`不支持的代理协议 "${scheme}"，仅支持 http / https / socks5 / socks5h`), { status: 400 });
  }
  if (!parsed.hostname) {
    throw Object.assign(new Error("代理地址缺少主机名"), { status: 400 });
  }
  const defaultPort = scheme === "https" ? 443 : scheme === "http" ? 80 : 1080;
  const port = parsed.port ? Number(parsed.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error("代理端口必须在 1 到 65535 之间"), { status: 400 });
  }

  if (parsed.username && !username) username = decodeURIComponent(parsed.username);
  if (parsed.password && !password) password = decodeURIComponent(parsed.password);

  const host = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
  const normalizedServer = `${scheme}://${host}:${port}`;
  const result: MuseProxyConfig = { server: normalizedServer };
  if (username) result.username = username;
  if (password) result.password = password;
  return result;
}

export function publicProxy(proxy: MuseProxyConfig | null | undefined): MusePublicProxyConfig | null {
  if (!proxy?.server) return null;
  return {
    server: proxy.server,
    username: proxy.username ?? "",
    hasPassword: Boolean(proxy.password),
  };
}

function parseProxyEndpoint(proxy: MuseProxyConfig) {
  const parsed = new URL(proxy.server);
  const scheme = parsed.protocol.replace(/:$/, "").toLowerCase();
  const port = parsed.port ? Number(parsed.port) : scheme === "https" ? 443 : scheme === "http" ? 80 : 1080;
  return {
    scheme,
    host: parsed.hostname.replace(/^\[|\]$/g, ""),
    port,
    username: proxy.username ?? "",
    password: proxy.password ?? "",
  };
}

function readUntil(socket: Socket, delimiter: Buffer, maxBytes: number, timeoutMs: number): Promise<{ head: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffer: Buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("代理握手超时"));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const onClose = () => {
      cleanup();
      reject(new Error("代理连接已提前关闭"));
    };

    const onData = (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      const index = buffer.indexOf(delimiter);
      if (index !== -1) {
        cleanup();
        resolve({ head: buffer.subarray(0, index + delimiter.length), rest: buffer.subarray(index + delimiter.length) });
        return;
      }
      if (buffer.length > maxBytes) {
        cleanup();
        reject(new Error("代理请求头过大"));
      }
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function readExact(socket: Socket, length: number, initial: Buffer, timeoutMs: number): Promise<{ data: Buffer; rest: Buffer }> {
  if (initial.length >= length) {
    return Promise.resolve({ data: initial.subarray(0, length), rest: initial.subarray(length) });
  }
  return new Promise((resolve, reject) => {
    let buffer = initial;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("SOCKS5 响应超时"));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const onClose = () => {
      cleanup();
      reject(new Error("SOCKS5 代理连接提前断开"));
    };

    const onData = (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      if (buffer.length >= length) {
        cleanup();
        resolve({ data: buffer.subarray(0, length), rest: buffer.subarray(length) });
      }
    };

    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function connectSocket(host: string, port: number, timeoutMs = 15000): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`连接代理 ${host}:${port} 超时`));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once("error", error => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function openSocks5Tunnel(
  proxyHost: string,
  proxyPort: number,
  username: string,
  password: string,
  targetHost: string,
  targetPort: number,
): Promise<{ socket: Socket; rest: Buffer }> {
  const upstream = await connectSocket(proxyHost, proxyPort);
  let rest: Buffer = Buffer.alloc(0);
  try {
    const hasAuth = Boolean(username);
    upstream.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greet = await readExact(upstream, 2, rest, 15000);
    rest = greet.rest;
    if (greet.data[0] !== 0x05) throw new Error("上游不是有效的 SOCKS5 代理");
    const method = greet.data[1];
    if (method === 0x02) {
      if (!hasAuth) throw new Error("SOCKS5 代理需要用户名和密码认证");
      const userBytes = Buffer.from(username, "utf8");
      const passBytes = Buffer.from(password, "utf8");
      if (userBytes.length > 255 || passBytes.length > 255) throw new Error("SOCKS5 认证信息过长");
      upstream.write(Buffer.concat([Buffer.from([0x01, userBytes.length]), userBytes, Buffer.from([passBytes.length]), passBytes]));
      const auth = await readExact(upstream, 2, rest, 15000);
      rest = auth.rest;
      if (auth.data[1] !== 0x00) throw new Error("SOCKS5 用户名或密码认证失败");
    } else if (method !== 0x00) {
      throw new Error(`SOCKS5 拒绝了认证方式 (0x${method?.toString(16)})`);
    }

    const hostBytes = Buffer.from(targetHost, "utf8");
    if (hostBytes.length > 255) throw new Error("目标主机名过长");
    const portBytes = Buffer.alloc(2);
    portBytes.writeUInt16BE(targetPort, 0);
    upstream.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, 0x03, hostBytes.length]), hostBytes, portBytes]));

    const reply = await readExact(upstream, 4, rest, 15000);
    rest = reply.rest;
    if (reply.data[0] !== 0x05 || reply.data[1] !== 0x00) {
      throw new Error(`SOCKS5 连接目标失败 (code=0x${reply.data[1]?.toString(16)})`);
    }
    const atyp = reply.data[3];
    if (atyp === 0x01) {
      const skip = await readExact(upstream, 6, rest, 10000);
      rest = skip.rest;
    } else if (atyp === 0x03) {
      const len = await readExact(upstream, 1, rest, 10000);
      const skip = await readExact(upstream, (len.data[0] ?? 0) + 2, len.rest, 10000);
      rest = skip.rest;
    } else if (atyp === 0x04) {
      const skip = await readExact(upstream, 18, rest, 10000);
      rest = skip.rest;
    }
    return { socket: upstream, rest };
  } catch (error) {
    upstream.destroy();
    throw error;
  }
}

function parseHostPort(authority: string, defaultPort: number): { host: string; port: number } {
  const trimmed = authority.trim();
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close !== -1) {
      const host = trimmed.slice(1, close);
      const portText = trimmed.slice(close + 1).replace(/^:/, "");
      return { host, port: portText ? Number(portText) : defaultPort };
    }
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon !== -1 && trimmed.indexOf(":") === colon) {
    return { host: trimmed.slice(0, colon), port: Number(trimmed.slice(colon + 1)) || defaultPort };
  }
  return { host: trimmed, port: defaultPort };
}

function pipeBidirectional(client: Socket, upstream: Socket, clientInitial?: Buffer, upstreamInitial?: Buffer) {
  if (clientInitial?.length) upstream.write(clientInitial);
  if (upstreamInitial?.length) client.write(upstreamInitial);
  client.pipe(upstream);
  upstream.pipe(client);
  const closeBoth = () => {
    if (!client.destroyed) client.destroy();
    if (!upstream.destroyed) upstream.destroy();
  };
  client.once("error", closeBoth);
  upstream.once("error", closeBoth);
  client.once("close", closeBoth);
  upstream.once("close", closeBoth);
}

/**
 * 本地 127.0.0.1 HTTP 代理中继：
 * 把带认证的 HTTP 代理或 SOCKS5/SOCKS5H 代理转换成无认证的本地 http://127.0.0.1:<port>，
 * 供 Chromium Target.createBrowserContext({ proxyServer }) 和 Bun fetch 统一使用。
 */
export class MuseProxyRelay {
  private readonly endpoint: ReturnType<typeof parseProxyEndpoint>;
  private readonly authHeader: string;
  private server: Server | null = null;
  private port = 0;
  private readonly sockets = new Set<Socket>();

  constructor(proxy: MuseProxyConfig) {
    this.endpoint = parseProxyEndpoint(proxy);
    this.authHeader = this.endpoint.username
      ? `Proxy-Authorization: Basic ${Buffer.from(`${this.endpoint.username}:${this.endpoint.password}`).toString("base64")}\r\n`
      : "";
  }

  get localUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<string> {
    if (this.server) return this.localUrl;
    const server = net.createServer(client => {
      this.sockets.add(client);
      client.once("close", () => { this.sockets.delete(client); });
      void this.handleClient(client);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this.localUrl;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = 0;
    for (const socket of this.sockets) {
      try { socket.destroy(); } catch {}
    }
    this.sockets.clear();
    if (!server) return;
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    await new Promise<void>(resolve => {
      server.close(() => resolve());
    });
  }

  private async handleClient(client: Socket) {
    try {
      const { head, rest } = await readUntil(client, Buffer.from("\r\n\r\n"), 65536, 15000);
      const text = head.toString("latin1");
      const lines = text.split("\r\n");
      const firstLine = lines[0] ?? "";
      const parts = firstLine.split(" ");
      if (parts.length < 3) {
        client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
      }
      const method = parts[0]!.toUpperCase();
      const target = parts[1]!;
      const version = parts[2]!;
      const headerLines = lines.slice(1).filter(line => line && !/^proxy-authorization:/i.test(line));

      if (this.endpoint.scheme === "socks5" || this.endpoint.scheme === "socks5h") {
        if (method === "CONNECT") {
          const { host, port } = parseHostPort(target, 443);
          const { socket: upstream, rest: upRest } = await openSocks5Tunnel(
            this.endpoint.host,
            this.endpoint.port,
            this.endpoint.username,
            this.endpoint.password,
            host,
            port,
          );
          client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          pipeBidirectional(client, upstream, rest, upRest);
          return;
        }

        const parsedUrl = new URL(target.startsWith("http://") || target.startsWith("https://") ? target : `http://${target}`);
        const port = parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === "https:" ? 443 : 80;
        const { socket: upstream, rest: upRest } = await openSocks5Tunnel(
          this.endpoint.host,
          this.endpoint.port,
          this.endpoint.username,
          this.endpoint.password,
          parsedUrl.hostname,
          port,
        );
        const relPath = `${parsedUrl.pathname || "/"}${parsedUrl.search}`;
        const filteredHeaders = headerLines.filter(line => !/^proxy-connection:/i.test(line));
        const forwardHead = Buffer.from(`${method} ${relPath} ${version}\r\n${filteredHeaders.join("\r\n")}\r\n\r\n`, "latin1");
        pipeBidirectional(client, upstream, Buffer.concat([forwardHead, rest]), upRest);
        return;
      }

      // 上游 HTTP/HTTPS 代理
      const upstream = await connectSocket(this.endpoint.host, this.endpoint.port);
      if (method === "CONNECT") {
        const connectReq = `CONNECT ${target} ${version}\r\nHost: ${target}\r\n${this.authHeader}\r\n`;
        upstream.write(connectReq, "latin1");
        const upHead = await readUntil(upstream, Buffer.from("\r\n\r\n"), 65536, 15000);
        client.write(upHead.head);
        const statusLine = upHead.head.toString("latin1").split("\r\n")[0] ?? "";
        if (!/\s200\b/.test(statusLine)) {
          client.destroy();
          upstream.destroy();
          return;
        }
        pipeBidirectional(client, upstream, rest, upHead.rest);
        return;
      }

      const forwardReq = Buffer.from(`${firstLine}\r\n${headerLines.join("\r\n")}\r\n${this.authHeader}\r\n`, "latin1");
      pipeBidirectional(client, upstream, Buffer.concat([forwardReq, rest]));
    } catch {
      if (!client.destroyed) {
        try {
          client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        } catch {
          client.destroy();
        }
      }
    }
  }
}

export async function fetchWithProxy(
  url: string,
  init: RequestInit = {},
  proxy?: MuseProxyConfig | null,
): Promise<Response> {
  if (!proxy?.server) return fetch(url, init);
  const relay = new MuseProxyRelay(proxy);
  const localProxyUrl = await relay.start();
  try {
    return await fetch(url, { ...init, proxy: localProxyUrl } as RequestInit);
  } finally {
    await relay.stop();
  }
}

function connectIpv4First(host: string, port: number, timeoutMs = 15000): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const isLiteralV6 = host.includes(":");
    const tryConnect = (family: 4 | 6, fallbackToV6: boolean) => {
      const socket = net.connect({ host, port, family });
      const timer = setTimeout(() => {
        socket.destroy();
        if (fallbackToV6) tryConnect(6, false);
        else reject(new Error(`连接 ${host}:${port} 超时`));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(socket);
      });
      socket.once("error", error => {
        clearTimeout(timer);
        if (fallbackToV6) tryConnect(6, false);
        else reject(error);
      });
    };
    tryConnect(isLiteralV6 ? 6 : 4, !isLiteralV6);
  });
}

/**
 * 本地 IPv4 优先直连中继：
 * 在存在异常 IPv6 默认路由（例如部分 TUN/VPN 环境导致 Chrome 走 IPv6 触发 ERR_CONNECTION_RESET 或 CDN 下载卡死）时，
 * 优先走 IPv4 建立直连（IPv4 不可达时自动回退 IPv6），避免重复重置与卡顿。
 */
export class DirectIpv4Relay {
  private server: Server | null = null;
  private port = 0;
  private sockets = new Set<Socket>();

  get localUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  private track(socket: Socket) {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
  }

  async start(): Promise<string> {
    if (this.server) return this.localUrl;
    const server = net.createServer(client => {
      this.track(client);
      void this.handleClient(client);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this.localUrl;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = 0;
    for (const socket of this.sockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    this.sockets.clear();
    if (!server) return;
    await new Promise<void>(resolve => {
      server.close(() => resolve());
    });
  }

  private async handleClient(client: Socket) {
    try {
      const { head, rest } = await readUntil(client, Buffer.from("\r\n\r\n"), 65536, 15000);
      const text = head.toString("latin1");
      const lines = text.split("\r\n");
      const firstLine = lines[0] ?? "";
      const parts = firstLine.split(" ");
      if (parts.length < 3) {
        client.end("HTTP/1.1 400 Bad Request\r\n\r\n");
        return;
      }
      const method = parts[0]!.toUpperCase();
      const target = parts[1]!;
      const version = parts[2]!;
      if (method === "CONNECT") {
        const { host, port } = parseHostPort(target, 443);
        const upstream = await connectIpv4First(host, port);
        this.track(upstream);
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        pipeBidirectional(client, upstream, rest);
        return;
      }
      const parsedUrl = new URL(target.startsWith("http://") || target.startsWith("https://") ? target : `http://${target}`);
      const port = parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === "https:" ? 443 : 80;
      const upstream = await connectIpv4First(parsedUrl.hostname.replace(/^\[|\]$/g, ""), port);
      this.track(upstream);
      const relPath = `${parsedUrl.pathname || "/"}${parsedUrl.search}`;
      const headerLines = lines.slice(1).filter(line => line && !/^proxy-(?:connection|authorization):/i.test(line));
      const forwardHead = Buffer.from(`${method} ${relPath} ${version}\r\n${headerLines.join("\r\n")}\r\n\r\n`, "latin1");
      pipeBidirectional(client, upstream, Buffer.concat([forwardHead, rest]));
    } catch {
      if (!client.destroyed) {
        try { client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"); } catch { client.destroy(); }
      }
    }
  }
}

const ipv6HealthCache = new Map<string, { preferIpv4: boolean; expiresAt: number }>();
const ipv6HealthInflight = new Map<string, Promise<boolean>>();

/** 探测目标域名在本机网络下经 IPv6 进行 TLS 握手是否异常（如 ERR_CONNECTION_RESET）；结果缓存 5 分钟。 */
export async function shouldPreferIpv4Relay(hostname: string): Promise<boolean> {
  const key = hostname.toLowerCase();
  const cached = ipv6HealthCache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.preferIpv4;
  const inflight = ipv6HealthInflight.get(key);
  if (inflight) return inflight;

  const task = (async () => {
    try {
      const addresses = await dns.resolve6(key).catch(() => [] as string[]);
      if (!addresses.length) return false;
      const ipv6Ok = await new Promise<boolean>(resolve => {
        const raw = net.connect({ host: addresses[0]!, port: 443, family: 6 });
        const socket = tls.connect({
          socket: raw,
          servername: key,
          rejectUnauthorized: false,
        });
        const done = (ok: boolean) => {
          clearTimeout(timer);
          socket.destroy();
          raw.destroy();
          resolve(ok);
        };
        const timer = setTimeout(() => done(false), 2500);
        raw.once("error", () => done(false));
        socket.once("secureConnect", () => done(true));
        socket.once("error", () => done(false));
      });
      return !ipv6Ok;
    } catch {
      return false;
    }
  })();

  ipv6HealthInflight.set(key, task);
  try {
    const preferIpv4 = await task;
    ipv6HealthCache.set(key, { preferIpv4, expiresAt: Date.now() + 5 * 60 * 1000 });
    return preferIpv4;
  } finally {
    ipv6HealthInflight.delete(key);
  }
}
