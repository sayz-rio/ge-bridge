(() => {
  if (window.__geBridgeMainInstalled) return;
  window.__geBridgeMainInstalled = true;

  const NS = "ge-bridge-ext";
  const IN = "ge-bridge";
  const captured = {
    authorization: null,
    xServerToken: null,
    apiToken: null,
    configId: null,
    experimentIds: null,
    dataStores: null,
    capturedAt: 0,
  };
  let lastSentHash = "";
  let lastCaptureSentAt = 0;
  let fetchChain = Promise.resolve();
  const origFetch = window.fetch.bind(window);

  function post(obj) {
    window.postMessage({ ns: NS, ...obj }, "*");
  }

  function maybeSendCapture() {
    if (!captured.authorization && !captured.apiToken) return;
    const hash = JSON.stringify([
      captured.authorization,
      captured.xServerToken,
      captured.apiToken,
      captured.configId,
      captured.experimentIds ? captured.experimentIds.length : 0,
      captured.dataStores,
    ]);
    if (hash === lastSentHash) return;
    lastSentHash = hash;
    lastCaptureSentAt = Date.now();
    post({
      type: "capture",
      material: {
        authorization: captured.authorization,
        xServerToken: captured.xServerToken,
        apiToken: captured.apiToken,
        configId: captured.configId,
        experimentIds: captured.experimentIds,
        dataStores: captured.dataStores,
        capturedAt: captured.capturedAt,
      },
    });
  }

  function noteHeaders(headers) {
    try {
      if (!headers) return;
      const get = (n) => {
        try {
          if (typeof headers.get === "function") return headers.get(n);
          if (Array.isArray(headers)) {
            const pair = headers.find((p) => String(p[0]).toLowerCase() === n);
            return pair ? pair[1] : null;
          }
          const key = Object.keys(headers).find((k) => k.toLowerCase() === n);
          return key ? headers[key] : null;
        } catch {
          return null;
        }
      };
      const auth = get("authorization");
      if (auth) captured.authorization = auth;
      const xst = get("x-server-token");
      if (xst) captured.xServerToken = xst;
      if (auth || xst) captured.capturedAt = Date.now();
    } catch {}
  }

  function noteBody(text) {
    try {
      if (typeof text !== "string" || !text.startsWith("{")) return;
      const o = JSON.parse(text);
      if (o.configId) captured.configId = o.configId;
      if (o.additionalParams && o.additionalParams.token) captured.apiToken = o.additionalParams.token;
      if (Array.isArray(o.experimentIdsForLogging)) captured.experimentIds = o.experimentIdsForLogging;
      const specs =
        o.streamAssistRequest?.toolsSpec?.vertexAiSearchSpec?.dataStoreSpecs ||
        o.advancedCompleteQueryRequest?.dataStoreSpecs ||
        o.searchRequest?.dataStoreSpecs;
      if (Array.isArray(specs) && specs.length) {
        captured.dataStores = specs.map((s) => String(s.dataStore).replace(/^projects\/[^/]+\/locations\/[^/]+\//, ""));
      }
      captured.capturedAt = Date.now();
    } catch {}
  }

  window.fetch = async function (...args) {
    try {
      const [input, init] = args;
      const url = typeof input === "string" ? input : (input && (input.href || input.url)) || "";
      if (String(url).includes("discoveryengine")) {
        if (typeof Request !== "undefined" && input instanceof Request) {
          noteHeaders(input.headers);
          if (input.method && input.method.toUpperCase() === "POST") {
            input
              .clone()
              .text()
              .then((t) => {
                noteBody(t);
                maybeSendCapture();
              })
              .catch(() => {});
          }
        }
        if (init) {
          noteHeaders(init.headers);
          noteBody(typeof init.body === "string" ? init.body : "");
        }
        maybeSendCapture();
      }
    } catch {}
    return origFetch(...args);
  };

  function hasTokens() {
    return !!(captured.authorization && captured.apiToken && Date.now() - captured.capturedAt < 50 * 60 * 1000);
  }

  async function runFetch(req) {
    const { fetchId, nonce } = req;
    try {
      const res = await origFetch(req.url, {
        method: req.method || "POST",
        headers: req.headers || {},
        credentials: "include",
        body: req.body || undefined,
      });
      if (!res.ok) {
        const t = await res.text().catch(() => "");
        post({ type: "error", id: fetchId, nonce, status: res.status, message: "HTTP " + res.status + " " + t.slice(0, 600) });
        return;
      }
      if (!res.body) {
        const t = await res.text().catch(() => "");
        if (t) post({ type: "chunk", id: fetchId, nonce, text: t });
        post({ type: "done", id: fetchId, nonce, status: res.status });
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = dec.decode(value, { stream: true });
        if (text) post({ type: "chunk", id: fetchId, nonce, text });
      }
      const tail = dec.decode();
      if (tail) post({ type: "chunk", id: fetchId, nonce, text: tail });
      post({ type: "done", id: fetchId, nonce, status: res.status });
    } catch (e) {
      post({ type: "error", id: fetchId, nonce, message: String((e && e.message) || e) });
    }
  }

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.ns !== IN) return;
    if (d.type === "state") {
      if (Date.now() - lastCaptureSentAt > 60000) {
        lastSentHash = "";
        maybeSendCapture();
      }
      post({ type: "state", nonce: d.nonce, hasTokens: hasTokens(), capturedAt: captured.capturedAt });
    } else if (d.type === "fetch") {
      fetchChain = fetchChain.then(() => runFetch(d.req || {})).catch(() => {});
    }
  });

  maybeSendCapture();
})();
