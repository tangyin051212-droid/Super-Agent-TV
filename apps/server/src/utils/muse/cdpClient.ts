type NetworkListener = (method: string, params: Record<string, unknown>) => void;

type PendingCall = {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class MuseCdpClient {
  private ws: WebSocket | null = null;
  private nextId = 0;
  private pending = new Map<number, PendingCall>();
  private networkListeners = new Set<NetworkListener>();
  private closed = false;

  async connect(wsUrl: string, timeoutMs = 15000): Promise<this> {
    if (this.ws) return this;
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error(`连接浏览器 CDP 超时 (${timeoutMs}ms)`));
      }, timeoutMs);

      ws.addEventListener("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.ws = ws;
        resolve();
      });

      ws.addEventListener("error", () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error("无法连接到浏览器 CDP WebSocket"));
        }
      });

      ws.addEventListener("message", event => {
        void (async () => {
          try {
            const raw = event.data;
            const text = typeof raw === "string"
              ? raw
              : raw instanceof Blob
                ? await raw.text()
                : ArrayBuffer.isView(raw)
                  ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8")
                  : Buffer.from(raw as ArrayBuffer).toString("utf8");
            const message = JSON.parse(text) as { id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } };
            if (typeof message.id !== "number") {
              if (message.method?.startsWith("Network.") && message.params) {
                for (const listener of this.networkListeners) listener(message.method, message.params);
              }
              return;
            }
            const entry = this.pending.get(message.id);
            if (!entry) return;
            this.pending.delete(message.id);
            clearTimeout(entry.timer);
            if (message.error) {
              entry.reject(new Error(`CDP 错误: ${message.error.message || JSON.stringify(message.error)}`));
            } else {
              entry.resolve(message.result ?? {});
            }
          } catch {
            // 忽略非 JSON 或事件帧
          }
        })();
      });

      ws.addEventListener("close", () => {
        this.closed = true;
        this.ws = null;
        this.networkListeners.clear();
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.reject(new Error("浏览器 CDP 连接已关闭"));
          this.pending.delete(id);
        }
      });
    });
    return this;
  }

  get isOpen(): boolean {
    return Boolean(this.ws && !this.closed && this.ws.readyState === WebSocket.OPEN);
  }

  onNetworkEvent(listener: NetworkListener) {
    this.networkListeners.add(listener);
    return () => this.networkListeners.delete(listener);
  }

  send(method: string, params?: Record<string, unknown>, timeoutMs = 30000): Promise<Record<string, unknown>> {
    const ws = this.ws;
    if (!ws || this.closed || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP 未连接，无法执行 ${method}`));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 调用超时: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params: params ?? {} }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async js<T = unknown>(expression: string, options: { awaitPromise?: boolean; timeoutMs?: number } = {}): Promise<T> {
    const response = await this.send(
      "Runtime.evaluate",
      {
        expression,
        returnByValue: true,
        awaitPromise: options.awaitPromise ?? false,
      },
      options.timeoutMs ?? 30000,
    );
    const exception = response.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (exception) {
      throw new Error(exception.exception?.description || exception.text || "页面脚本执行异常");
    }
    const result = response.result as { value?: T } | undefined;
    return result?.value as T;
  }

  close(): void {
    this.closed = true;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("CDP 连接已主动关闭"));
      this.pending.delete(id);
    }
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }
}
