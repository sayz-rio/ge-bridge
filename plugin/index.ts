import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Model, Plugin, Provider } from "@opencode/plugin";
import { executeFetch, listTabs, readCapture } from "./cdp.ts";

type Options = {
  baseURL?: string;
  name?: string;
  cdpPort?: number;
  serverExe?: string;
};

const MODEL_DEFS = [
  { id: "auto", name: "GE Auto" },
  { id: "gemini-4-neon", name: "Gemini 4 Neon" },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
  { id: "gemini-4-argon", name: "Gemini 4 Argon" },
  { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
  { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash" },
  { id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro (Preview)" },
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function readEnvFile(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^"|"$/g, "").replace(/^'|'$/g, "");
  }
  return out;
}

const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const envDir = path.join(configHome, "ge-bridge");
const envPath = path.join(envDir, ".env");

function ensureEnv(): { secret: string; apiKey: string; port: number } {
  const existing = readEnvFile(envPath);
  const secret = existing.BRIDGE_SECRET || crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
  const apiKey = existing.CLIENT_API_KEY || "ge-" + crypto.randomUUID().replaceAll("-", "");
  const port = Number(existing.PORT || 47873);
  if (!existing.BRIDGE_SECRET || !existing.CLIENT_API_KEY) {
    mkdirSync(envDir, { recursive: true });
    writeFileSync(envPath, `BRIDGE_SECRET="${secret}"\nCLIENT_API_KEY="${apiKey}"\nPORT="${port}"\n`, "utf8");
    console.log(`[ge-bridge] wrote ${envPath}`);
  }
  return { secret, apiKey, port };
}

function findServerExe(explicit?: string): string | null {
  const candidates = [
    explicit,
    process.env.GE_BRIDGE_EXE,
    path.join(import.meta.dir, "..", "ge-bridge.exe"),
    path.join(os.homedir(), "ge-bridge", "ge-bridge.exe"),
    path.join(process.cwd(), "ge-bridge.exe"),
  ].filter((c): c is string => !!c);
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

export default Plugin.define({
  id: "ge-bridge",
  async setup(ctx) {
    const opts = (ctx.options || {}) as Options;
    const env = ensureEnv();
    const baseURL = (opts.baseURL || `http://127.0.0.1:${env.port}`).replace(/\/$/, "");
    const serverBase = baseURL.replace(/\/v1$/, "");
    const cdpPort = opts.cdpPort || 9222;
    const providerID = Provider.ID.make("ge");
    let stopped = false;
    let lastCaptureHash = "";
    let lastCaptureAt = 0;
    let cdpWarned = false;

    async function serverHealthy(): Promise<boolean> {
      try {
        const res = await fetch(`${serverBase}/health`, { signal: AbortSignal.timeout(2000) });
        return res.ok;
      } catch {
        return false;
      }
    }

    async function ensureServer(): Promise<void> {
      if (await serverHealthy()) return;
      const exe = findServerExe(opts.serverExe);
      if (!exe) {
        console.warn("[ge-bridge] server exe not found. Run `bun run build` in your ge-bridge clone, or set GE_BRIDGE_EXE.");
        return;
      }
      const child = spawn(exe, [], {
        cwd: path.dirname(exe),
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
      console.log(`[ge-bridge] spawned server ${exe} pid=${child.pid}`);
      for (let i = 0; i < 20; i++) {
        await sleep(500);
        if (await serverHealthy()) return;
      }
      console.warn("[ge-bridge] server did not become healthy after spawn");
    }

    async function postJob(id: string, kind: string, body: Record<string, unknown>): Promise<void> {
      await fetch(`${serverBase}/ext/jobs/${id}/${kind}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bridge-secret": env.secret },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
    }

    async function refreshCapture(): Promise<void> {
      let tabs;
      try {
        tabs = await listTabs(cdpPort);
        if (cdpWarned) {
          cdpWarned = false;
          console.log("[ge-bridge] Brave CDP reachable again");
        }
      } catch {
        if (!cdpWarned) {
          cdpWarned = true;
          console.warn(`[ge-bridge] Brave CDP unreachable on port ${cdpPort}. Relaunch Brave with --remote-debugging-port=${cdpPort}`);
        }
        return;
      }
      if (!tabs.length) return;
      try {
        const material = await readCapture(tabs[0]);
        if (!material || !material.apiToken) return;
        const hash = JSON.stringify(material);
        if (hash === lastCaptureHash && Date.now() - lastCaptureAt < 60000) return;
        lastCaptureHash = hash;
        lastCaptureAt = Date.now();
        await fetch(`${serverBase}/ext/capture`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-bridge-secret": env.secret },
          body: JSON.stringify({ material }),
          signal: AbortSignal.timeout(15000),
        });
      } catch {}
    }

    async function executeJob(job: Record<string, unknown>): Promise<void> {
      const id = String(job.id || "");
      const nonce = String(job.nonce || "");
      try {
        const tabs = await listTabs(cdpPort).catch(() => null);
        if (!tabs) throw new Error(`Brave CDP unreachable on port ${cdpPort}. Relaunch Brave with --remote-debugging-port=${cdpPort}`);
        if (!tabs.length) throw new Error("Gemini Enterprise tab not found in Brave. Open the tab and log in there.");
        const jobFields = {
          id,
          nonce,
          url: String(job.url || ""),
          method: typeof job.method === "string" ? job.method : "POST",
          headers: (job.headers || {}) as Record<string, string>,
          body: typeof job.body === "string" ? job.body : undefined,
        };
        let result;
        try {
          result = await executeFetch(tabs[0], jobFields, 240000);
        } catch (e) {
          const msg = String((e as Error)?.message || e);
          const bodyText = typeof job.body === "string" ? job.body : "";
          const retryable =
            /Inspected target navigated or closed|Target closed|Execution context was destroyed/i.test(msg) &&
            !bodyText.includes("actionExecutionParams");
          if (!retryable) throw e;
          console.warn("[ge-bridge] CDP target navigated during fetch. Retrying once on a fresh tab.");
          await sleep(1000);
          const freshTabs = await listTabs(cdpPort).catch(() => null);
          if (!freshTabs?.length) throw new Error("Gemini Enterprise tab not found in Brave. Open the tab and log in there.");
          result = await executeFetch(freshTabs[0], jobFields, 240000);
        }
        if (result.status >= 400) {
          await postJob(id, "error", { nonce, status: result.status, message: `HTTP ${result.status} ${result.text.slice(0, 600)}` });
          return;
        }
        if (result.text) await postJob(id, "chunk", { nonce, text: result.text });
        await postJob(id, "done", { nonce, status: result.status });
      } catch (e) {
        try {
          await postJob(id, "error", { nonce, message: String((e as Error)?.message || e) });
        } catch {}
      }
    }

    async function pollLoop(): Promise<void> {
      await ensureServer();
      while (!stopped) {
        try {
          await refreshCapture();
          const res = await fetch(`${serverBase}/ext/poll?wait=25`, {
            headers: { "x-bridge-secret": env.secret, "x-ge-has-tokens": "0" },
            signal: AbortSignal.timeout(35000),
          });
          if (res.status === 200) {
            const job = (await res.json()) as Record<string, unknown>;
            await executeJob(job);
          } else if (res.status !== 204) {
            await sleep(2000);
          }
        } catch {
          await sleep(2000);
          if (!(await serverHealthy())) await ensureServer();
        }
      }
    }

    void pollLoop();

    const models = MODEL_DEFS.map((m) => {
      const id = Model.ID.make(m.id);
      const base = Model.Info.default(providerID, id);
      return {
        ...base,
        name: m.name,
        capabilities: { tools: true, input: ["text"], output: ["text"] },
        variants: [{ id: "low" }, { id: "medium" }, { id: "high" }],
      };
    });

    const providerInfo = {
      ...Provider.Info.empty(providerID),
      name: opts.name || "Gemini Enterprise",
      activation: "enabled" as const,
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `${serverBase}/v1`, apiKey: env.apiKey },
    };

    await ctx.provider.transform((editor) => {
      const existing = editor.get(providerID);
      if (existing) editor.remove(providerID);
      editor.add({ info: providerInfo, models });
    });

    return () => {
      stopped = true;
    };
  },
});
