import http from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import zlib from "node:zlib";

const nodeFallbackHosts = new Set<string>();
const nullBodyStatuses = new Set([101, 204, 205, 304]);
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const maxRedirects = 10;

function extractHostname(input: Parameters<typeof fetch>[0]): string {
  try {
    const raw = input instanceof Request ? input.url : String(input);
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function isSocketFallbackError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const info = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  if (info.name === "AbortError" || info.name === "TimeoutError") return false;
  const code = String(info.code ?? "").toUpperCase();
  if (["ECONNRESET", "ERR_SOCKET_CLOSED", "EPIPE", "ECONNABORTED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"].includes(code)) {
    return true;
  }
  const message = String(info.message ?? "");
  if (/ECONNRESET|socket connection was closed|socket closed|unable to connect|tls|ssl|connection reset/i.test(message)) {
    return true;
  }
  if (info.cause && info.cause !== error) return isSocketFallbackError(info.cause);
  return false;
}

async function serializeBody(
  body: RequestInit["body"] | null | undefined,
  headers: Headers,
): Promise<Buffer | undefined> {
  if (body == null) return undefined;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) {
    if (!headers.has("content-type")) headers.set("content-type", "application/x-www-form-urlencoded;charset=UTF-8");
    return Buffer.from(body.toString(), "utf8");
  }
  const temp = new Response(body);
  const contentType = temp.headers.get("content-type");
  if (contentType && !headers.has("content-type")) headers.set("content-type", contentType);
  return Buffer.from(await temp.arrayBuffer());
}

function createAbortError(signal?: AbortSignal | null): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted.");
  err.name = "AbortError";
  return err;
}

function decodeStream(stream: http.IncomingMessage, encodingHeader: string | undefined): { stream: Readable; decoded: boolean } {
  const encoding = (encodingHeader ?? "").trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") {
    return { stream: stream.pipe(zlib.createGunzip()), decoded: true };
  }
  if (encoding === "deflate") {
    return { stream: stream.pipe(zlib.createInflate()), decoded: true };
  }
  if (encoding === "br") {
    return { stream: stream.pipe(zlib.createBrotliDecompress()), decoded: true };
  }
  return { stream, decoded: false };
}

type RedirectMode = "follow" | "error" | "manual";

async function sendNodeRequest(
  urlString: string,
  method: string,
  headers: Headers,
  bodyBuffer: Buffer | undefined,
  signal: AbortSignal | undefined,
  redirectMode: RedirectMode,
  redirectCount: number,
): Promise<Response> {
  if (signal?.aborted) throw createAbortError(signal);
  const parsed = new URL(urlString);
  const isHttps = parsed.protocol === "https:";
  if (!isHttps && parsed.protocol !== "http:") {
    throw new TypeError(`Unsupported protocol: ${parsed.protocol}`);
  }

  const outHeaders: Record<string, string> = {};
  headers.forEach((value, key) => {
    outHeaders[key] = value;
  });
  if (!headers.has("accept-encoding")) outHeaders["accept-encoding"] = "gzip, deflate, br";
  if (bodyBuffer && !headers.has("content-length")) outHeaders["content-length"] = String(bodyBuffer.byteLength);

  const client = isHttps ? https : http;

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(err);
    };

    const req = client.request(
      parsed,
      {
        method,
        headers: outHeaders,
        family: 4,
      },
      res => {
        const status = res.statusCode ?? 500;
        const statusText = res.statusMessage ?? "";
        const location = res.headers.location;

        if (location && redirectStatuses.has(status)) {
          res.resume();
          if (redirectMode === "error") {
            finishReject(new TypeError("Unexpected redirect response"));
            return;
          }
          if (redirectMode === "follow") {
            if (redirectCount >= maxRedirects) {
              finishReject(new TypeError("Too many redirects"));
              return;
            }
            const nextUrl = new URL(location, parsed);
            const nextHeaders = new Headers(headers);
            if (nextUrl.origin !== parsed.origin) {
              nextHeaders.delete("authorization");
              nextHeaders.delete("cookie");
            }
            const switchToGet = status === 303 || ((status === 301 || status === 302) && method === "POST");
            const nextMethod = switchToGet ? "GET" : method;
            const nextBody = switchToGet ? undefined : bodyBuffer;
            if (switchToGet) {
              nextHeaders.delete("content-length");
              nextHeaders.delete("content-type");
            }
            cleanupAbort();
            settled = true;
            void sendNodeRequest(nextUrl.toString(), nextMethod, nextHeaders, nextBody, signal, redirectMode, redirectCount + 1)
              .then(resolve, reject);
            return;
          }
        }

        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) {
            for (const item of value) responseHeaders.append(key, item);
          } else {
            responseHeaders.append(key, value);
          }
        }

        if (nullBodyStatuses.has(status) || method === "HEAD") {
          res.resume();
          cleanupAbort();
          settled = true;
          resolve(new Response(null, { status, statusText, headers: responseHeaders }));
          return;
        }

        const { stream: bodyNodeStream, decoded } = decodeStream(res, typeof res.headers["content-encoding"] === "string" ? res.headers["content-encoding"] : undefined);
        if (decoded) {
          responseHeaders.delete("content-encoding");
          responseHeaders.delete("content-length");
        }

        const webStream = new ReadableStream<Uint8Array>({
          start(controller) {
            const onStreamAbort = () => {
              const abortErr = createAbortError(signal);
              bodyNodeStream.destroy(abortErr);
              res.destroy(abortErr);
              try { controller.error(abortErr); } catch {}
            };
            const detachStreamAbort = () => {
              signal?.removeEventListener("abort", onStreamAbort);
            };
            if (signal) {
              if (signal.aborted) {
                onStreamAbort();
                return;
              }
              signal.addEventListener("abort", onStreamAbort, { once: true });
            }
            bodyNodeStream.on("data", (chunk: Buffer | Uint8Array | string) => {
              const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
              try {
                controller.enqueue(bytes);
              } catch {
                detachStreamAbort();
                bodyNodeStream.destroy();
              }
            });
            bodyNodeStream.on("end", () => {
              detachStreamAbort();
              try { controller.close(); } catch {}
            });
            bodyNodeStream.on("error", err => {
              detachStreamAbort();
              try { controller.error(err); } catch {}
            });
          },
          cancel() {
            bodyNodeStream.destroy();
            res.destroy();
          },
        });

        cleanupAbort();
        settled = true;
        resolve(new Response(webStream, { status, statusText, headers: responseHeaders }));
      },
    );

    const onAbort = () => {
      const abortErr = createAbortError(signal);
      req.destroy(abortErr);
      finishReject(abortErr);
    };
    const cleanupAbort = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("error", err => {
      finishReject(signal?.aborted ? createAbortError(signal) : err);
    });

    if (bodyBuffer) req.end(bodyBuffer);
    else req.end();
  });
}

async function nodeHttpFetch(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  let urlString: string;
  let method: string;
  let headers: Headers;
  let signal: AbortSignal | undefined;
  let redirectMode: RedirectMode = (init?.redirect as RedirectMode | undefined) ?? "follow";
  let bodyBuffer: Buffer | undefined;

  if (input instanceof Request) {
    urlString = input.url;
    method = (init?.method ?? input.method ?? "GET").toUpperCase();
    headers = new Headers(input.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((value, key) => headers.set(key, value));
    }
    signal = init?.signal ?? input.signal ?? undefined;
    redirectMode = ((init?.redirect ?? input.redirect) as RedirectMode | undefined) ?? "follow";
    if (init?.body !== undefined) {
      bodyBuffer = await serializeBody(init.body, headers);
    } else if (input.body !== null) {
      bodyBuffer = Buffer.from(await input.arrayBuffer());
    }
  } else {
    urlString = String(input);
    method = (init?.method ?? "GET").toUpperCase();
    headers = new Headers(init?.headers);
    signal = init?.signal ?? undefined;
    bodyBuffer = await serializeBody(init?.body, headers);
  }

  return sendNodeRequest(urlString, method, headers, bodyBuffer, signal, redirectMode, 0);
}

const safeFetchImpl = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
  const host = extractHostname(input);
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);

  if (host && nodeFallbackHosts.has(host)) {
    return nodeHttpFetch(input, init);
  }

  const canCloneRequest = input instanceof Request && input.body !== null && init?.body === undefined;
  const fallbackRequest = canCloneRequest ? (input.clone() as unknown as Parameters<typeof fetch>[0]) : undefined;

  try {
    return await fetch(input, init);
  } catch (error) {
    if (signal?.aborted || !isSocketFallbackError(error)) throw error;
    const isUnreusableStream = init?.body instanceof ReadableStream;
    if (isUnreusableStream) throw error;
    if (host) nodeFallbackHosts.add(host);
    return nodeHttpFetch(fallbackRequest ?? input, fallbackRequest ? { ...init, body: undefined } : init);
  }
};

export const safeFetch: typeof fetch = Object.assign(safeFetchImpl, {
  preconnect: fetch.preconnect,
}) as typeof fetch;
