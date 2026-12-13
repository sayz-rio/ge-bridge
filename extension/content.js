(() => {
  const IN = "ge-bridge";
  const OUT = "ge-bridge-ext";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const pendingState = new Map();

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.ns !== OUT) return;
    if (d.type === "state") {
      const res = pendingState.get(d.nonce);
      pendingState.delete(d.nonce);
      if (res) res(d);
      return;
    }
    try {
      chrome.runtime.sendMessage({ ...d, ns: "ge-bridge-ext-sw" });
    } catch {}
  });

  async function getState() {
    const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    return Promise.race([
      new Promise((res) => {
        pendingState.set(nonce, res);
        window.postMessage({ ns: IN, type: "state", nonce }, "*");
      }),
      sleep(1500).then(() => null),
    ]);
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.ns !== IN) return false;
    if (msg.type === "state") {
      getState().then((st) => {
        try {
          sendResponse({ hasTokens: !!(st && st.hasTokens), capturedAt: st ? st.capturedAt : 0 });
        } catch {}
      });
      return true;
    }
    if (msg.type === "fetch") {
      window.postMessage({ ns: IN, type: "fetch", req: msg.req }, "*");
    }
    return false;
  });
})();
