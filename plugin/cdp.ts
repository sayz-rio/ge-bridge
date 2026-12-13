type TabInfo = { id: string; url: string; webSocketDebuggerUrl: string };
type FetchJob = {
  id: string;
  nonce: string;
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
};

const CAPTURE_SCRIPT = String.raw`(() => {
  if (window.__geCaptureInstalled) return "already";
  window.__geCaptureInstalled = true;
  window.__geCapture = window.__geCapture || { authorization: null, xServerToken: null, apiToken: null, configId: null, experimentIds: null, dataStores: null, capturedAt: 0 };
  const orig = window.fetch.bind(window);
  const noteH = (h) => {
    try {
      if (!h) return;
      const get = (n) => {
        try {
          if (typeof h.get === "function") return h.get(n);
          if (Array.isArray(h)) { const p = h.find((x) => String(x[0]).toLowerCase() === n); return p ? p[1] : null; }
          const k = Object.keys(h).find((x) => x.toLowerCase() === n);
          return k ? h[k] : null;
        } catch { return null; }
      };
      const a = get("authorization");
      if (a) window.__geCapture.authorization = a;
      const x = get("x-server-token");
      if (x) window.__geCapture.xServerToken = x;
      if (a || x) window.__geCapture.capturedAt = Date.now();
    } catch {}
  };
  const noteB = (t) => {
    try {
      if (typeof t !== "string" || !t.startsWith("{")) return;
      const o = JSON.parse(t);
      if (o.configId) window.__geCapture.configId = o.configId;
      if (o.additionalParams && o.additionalParams.token) window.__geCapture.apiToken = o.additionalParams.token;
      if (Array.isArray(o.experimentIdsForLogging)) window.__geCapture.experimentIds = o.experimentIdsForLogging;
      const specs = (o.streamAssistRequest && o.streamAssistRequest.toolsSpec && o.streamAssistRequest.toolsSpec.vertexAiSearchSpec && o.streamAssistRequest.toolsSpec.vertexAiSearchSpec.dataStoreSpecs) || (o.advancedCompleteQueryRequest && o.advancedCompleteQueryRequest.dataStoreSpecs) || (o.searchRequest && o.searchRequest.dataStoreSpecs);
      if (Array.isArray(specs) && specs.length) window.__geCapture.dataStores = specs.map((s) => String(s.dataStore).replace(/^projects\/[^/]+\/locations\/[^/]+\//, ""));
      window.__geCapture.capturedAt = Date.now();
    } catch {}
  };
  window.fetch = async function (...args) {
    try {
      const [input, init] = args;
      const url = typeof input === "string" ? input : (input && (input.href || input.url)) || "";
      if (String(url).includes("discoveryengine")) {
        if (typeof Request !== "undefined" && input instanceof Request) {
          noteH(input.headers);
          if (input.method && input.method.toUpperCase() === "POST") {
            input.clone().text().then((t) => noteB(t)).catch(() => {});
          }
        }
        if (init) { noteH(init.headers); noteB(typeof init.body === "string" ? init.body : ""); }
      }
    } catch {}
    return orig(...args);
  };
  return "installed";
})()`;

class CdpConnection {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>();

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } };
        if (msg.id != null && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) p.rej(new Error(msg.error.message || "CDP error"));
          else p.res(msg.result);
        }
      } catch {}
    });
  }

  async open(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => { cleanup(); resolve(); };
      const onErr = () => { cleanup(); reject(new Error("CDP websocket connect failed")); };
      const cleanup = () => {
        this.ws.removeEventListener("open", onOpen);
        this.ws.removeEventListener("error", onErr);
      };
      this.ws.addEventListener("open", onOpen);
      this.ws.addEventListener("error", onErr);
    });
  }

  async call(method: string, params: Record<string, unknown>, timeoutMs = 180000): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    const promise = new Promise<Record<string, unknown>>((res, rej) => {
      this.pending.set(id, { res: res as (v: unknown) => void, rej });
      setTimeout(() => {
        if (this.pending.delete(id)) rej(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
    });
    this.ws.send(JSON.stringify({ id, method, params }));
    return promise;
  }

  async evaluate(expression: string, timeoutMs = 180000): Promise<unknown> {
    const r = await this.call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, timeout: timeoutMs }, timeoutMs + 15000);
    const result = r.result as { value?: unknown; subtype?: string; description?: string } | undefined;
    const exc = r.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (exc) throw new Error(exc.exception?.description || exc.text || "page evaluate failed");
    return result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
    for (const p of this.pending.values()) p.rej(new Error("CDP connection closed"));
    this.pending.clear();
  }
}

export async function listTabs(cdpPort: number): Promise<TabInfo[]> {
  const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`CDP list failed: ${res.status}`);
  const arr = (await res.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string; id?: string }>;
  return arr
    .filter((t) => t.type === "page" && (t.url || "").includes("vertexaisearch.cloud.google") && t.webSocketDebuggerUrl)
    .map((t) => ({ id: t.id || "", url: t.url || "", webSocketDebuggerUrl: t.webSocketDebuggerUrl as string }));
}

async function withTab<T>(tab: TabInfo, fn: (conn: CdpConnection) => Promise<T>): Promise<T> {
  const conn = new CdpConnection(tab.webSocketDebuggerUrl);
  try {
    await conn.open();
    await conn.evaluate("1");
    return await fn(conn);
  } finally {
    conn.close();
  }
}

export async function readCapture(tab: TabInfo): Promise<Record<string, unknown> | null> {
  return withTab(tab, async (conn) => {
    await conn.evaluate(CAPTURE_SCRIPT, 30000);
    const value = await conn.evaluate("window.__geCapture || null", 30000);
    return (value && typeof value === "object" ? (value as Record<string, unknown>) : null) as Record<string, unknown> | null;
  });
}

export async function executeFetch(tab: TabInfo, job: FetchJob, timeoutMs = 240000): Promise<{ status: number; text: string }> {
  return withTab(tab, async (conn) => {
    await conn.evaluate(CAPTURE_SCRIPT, 30000);
    const expr = `(async () => {
      const res = await fetch(${JSON.stringify(job.url)}, {
        method: ${JSON.stringify(job.method || "POST")},
        headers: ${JSON.stringify(job.headers || {})},
        credentials: "include",
        body: ${job.body ? JSON.stringify(job.body) : "null"}
      });
      const text = await res.text();
      return { status: res.status, text };
    })()`;
    const value = await conn.evaluate(expr, timeoutMs);
    if (!value || typeof value !== "object") throw new Error("CDP fetch returned no value");
    const v = value as { status?: number; text?: string };
    return { status: v.status || 0, text: v.text || "" };
  });
}
