let swConfigLoaded = false;
try {
  importScripts("sw-config.js");
  swConfigLoaded = true;
} catch {}

const CFG = self.GE_BRIDGE_CONFIG || { baseUrl: "http://127.0.0.1:47873", secret: "" };
const bridgeConfigured = swConfigLoaded && !!CFG.secret;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pendingJobs = new Map();
let relayChain = Promise.resolve();
let lastState = { hasTokens: false, tabId: null, at: 0 };
let loopRunning = false;

async function relayToServer(d) {
  try {
    if (d.type === "chunk") {
      await fetch(CFG.baseUrl + "/ext/jobs/" + d.id + "/chunk", {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-secret": CFG.secret },
        body: JSON.stringify({ nonce: d.nonce, text: d.text }),
        signal: AbortSignal.timeout(15000),
      });
    } else if (d.type === "capture") {
      await fetch(CFG.baseUrl + "/ext/capture", {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-secret": CFG.secret },
        body: JSON.stringify({ material: d.material }),
        signal: AbortSignal.timeout(15000),
      });
    } else if (d.type === "done" || d.type === "error") {
      await fetch(CFG.baseUrl + "/ext/jobs/" + d.id + "/" + d.type, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-secret": CFG.secret },
        body: JSON.stringify({ nonce: d.nonce, sessionName: d.sessionName, modelInfo: d.modelInfo, message: d.message, status: d.status }),
        signal: AbortSignal.timeout(15000),
      });
    }
  } catch {
  } finally {
    if (d.type === "done" || d.type === "error") {
      const done = pendingJobs.get(d.id);
      pendingJobs.delete(d.id);
      if (done) done();
    }
  }
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.ns !== "ge-bridge-ext-sw") return false;
  if (msg.type === "state") {
    lastState = { hasTokens: !!msg.hasTokens, tabId: sender.tab ? sender.tab.id : null, at: Date.now() };
    return false;
  }
  relayChain = relayChain.then(() => relayToServer(msg));
  return false;
});

async function findGeTab() {
  const tabs = await chrome.tabs.query({ url: "https://vertexaisearch.cloud.google/*" });
  return tabs.length ? tabs[0] : null;
}

async function askTabState(tabId) {
  try {
    return await chrome.tabs.sendMessage(tabId, { ns: "ge-bridge", type: "state" });
  } catch {
    return null;
  }
}

async function loop() {
  for (;;) {
    try {
      if (!bridgeConfigured) {
        await sleep(3000);
        continue;
      }
      const tab = await findGeTab();
      if (!tab) {
        lastState = { hasTokens: false, tabId: null, at: Date.now() };
        await sleep(2000);
        continue;
      }
      const st = await askTabState(tab.id);
      const hasTokens = !!(st && st.hasTokens);
      if (st) lastState = { hasTokens, tabId: tab.id, at: Date.now() };

      const res = await fetch(CFG.baseUrl + "/ext/poll?wait=25", {
        headers: {
          "x-bridge-secret": CFG.secret,
          "x-ge-has-tokens": hasTokens ? "1" : "0",
        },
        signal: AbortSignal.timeout(35000),
      });
      if (res.status === 200) {
        const job = await res.json();
        const doneP = new Promise((r) => pendingJobs.set(job.id, r));
        try {
          await chrome.tabs.sendMessage(tab.id, {
            ns: "ge-bridge",
            type: "fetch",
            req: { fetchId: job.id, nonce: job.nonce, url: job.url, method: job.method, headers: job.headers, body: job.body },
          });
          await Promise.race([doneP, sleep(240000)]);
        } catch (e) {
          const msg = { type: "error", id: job.id, nonce: job.nonce, message: "tab dispatch failed: " + String((e && e.message) || e) };
          relayChain = relayChain.then(() => relayToServer(msg));
        }
        pendingJobs.delete(job.id);
      } else if (res.status !== 204) {
        await sleep(2000);
      }
    } catch {
      await sleep(1000);
    }
  }
}

function startLoop() {
  if (loopRunning) return;
  loopRunning = true;
  loop()
    .catch(() => {})
    .finally(() => {
      loopRunning = false;
    });
}

// MV3 service workers are killed after ~30s idle. The long job wait can take
// longer than that, so a periodic alarm wakes a fresh worker to resume polling.
try {
  chrome.alarms.create("ge-bridge-watchdog", { periodInMinutes: 0.5 });
} catch {}
chrome.alarms.onAlarm.addListener(() => {
  if (!loopRunning) startLoop();
});
chrome.runtime.onStartup.addListener(() => startLoop());
startLoop();
