import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";

function findProjectDir(): string {
  const candidates = [path.dirname(process.execPath), import.meta.dir, path.join(import.meta.dir, "..")];
  for (const c of candidates) {
    if (existsSync(path.join(c, "extension", "manifest.json"))) return c;
  }
  return candidates[0];
}

const projectDir = findProjectDir();
const extensionDir = path.join(projectDir, "extension");
const serverExe = path.join(projectDir, "ge-bridge.exe");
const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const envDir = path.join(configHome, "ge-bridge");
const envPath = path.join(envDir, ".env");

function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

function readEnv(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^"|"$/g, "").replace(/^'|'$/g, "");
  }
  return out;
}

const existing = readEnv(envPath);
const bridgeSecret = existing.BRIDGE_SECRET || crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
const clientApiKey = existing.CLIENT_API_KEY || "ge-" + crypto.randomUUID().replaceAll("-", "");
const port = existing.PORT || "47873";

ensureDir(envDir);
writeFileSync(envPath, `BRIDGE_SECRET="${bridgeSecret}"\nCLIENT_API_KEY="${clientApiKey}"\nPORT="${port}"\n`, "utf8");
console.log(`Wrote ${envPath}`);

let rl: ReturnType<typeof createInterface> | null = null;
async function confirm(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return true;
  rl ??= createInterface({ input: process.stdin, output: process.stdout });
  const answer = await rl.question(`${question} [Y/n] `);
  const v = answer.trim().toLowerCase();
  return v === "" || v === "y" || v === "yes";
}

async function serverHealthy(): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (existsSync(path.join(extensionDir, "manifest.json"))) {
  writeFileSync(
    path.join(extensionDir, "config.js"),
    `window.__GE_BRIDGE_CONFIG__ = { baseUrl: "http://127.0.0.1:${port}", secret: "${bridgeSecret}" };\n`,
    "utf8",
  );
  writeFileSync(
    path.join(extensionDir, "sw-config.js"),
    `self.GE_BRIDGE_CONFIG = { baseUrl: "http://127.0.0.1:${port}", secret: "${bridgeSecret}" };\n`,
    "utf8",
  );
  console.log(`Wrote extension configs in ${extensionDir}`);
} else {
  console.log(`WARNING: extension files not found next to setup (${extensionDir}). Download the full ge-bridge-windows.zip bundle so the extension folder is present.`);
}

const pluginSrc = path.join(projectDir, "plugin");
let pluginInstalled = false;
if (existsSync(path.join(pluginSrc, "index.ts")) && existsSync(path.join(pluginSrc, "cdp.ts"))) {
  if (await confirm("Install OpenCode plugin copy (~/.config/opencode/plugins/ge-bridge)?")) {
    const dest = path.join(configHome, "opencode", "plugins", "ge-bridge");
    ensureDir(dest);
    copyFileSync(path.join(pluginSrc, "index.ts"), path.join(dest, "index.ts"));
    copyFileSync(path.join(pluginSrc, "cdp.ts"), path.join(dest, "cdp.ts"));
    pluginInstalled = true;
    console.log(`Installed plugin copy: ${dest}`);
  }
}

const snippetPath = path.join(projectDir, "opencode-config-snippet.jsonc");
writeFileSync(
  snippetPath,
  `// ge-bridge OpenCode config: merge into ~/.config/opencode/opencode.jsonc
// The "plugins" entry is only needed when the plugin copy was installed by setup.
{
  "plugins": ["./plugins/ge-bridge/index.ts"],
  "providers": {
    "ge": {
      "name": "Gemini Enterprise",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:${port}/v1", "apiKey": "${clientApiKey}" },
      "models": { "gemini-4-argon": { "name": "Gemini 4 Argon", "capabilities": { "tools": true } } }
    }
  }
}
`,
  "utf8",
);
console.log(`Wrote OpenCode config snippet: ${snippetPath}`);

if (process.platform === "win32" && existsSync(serverExe)) {
  if (await confirm("Create autostart launcher in Windows Startup folder?")) {
    const startup = path.join(
      process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
      "Microsoft",
      "Windows",
      "Start Menu",
      "Programs",
      "Startup",
    );
    ensureDir(startup);
    writeFileSync(path.join(startup, "ge-bridge.vbs"), `CreateObject("Wscript.Shell").Run """${serverExe}""", 0, False\r\n`, "utf8");
    console.log(`Wrote ${path.join(startup, "ge-bridge.vbs")}`);
  }
}

if (existsSync(serverExe)) {
  if (await serverHealthy()) {
    console.log(`Server already running on port ${port}.`);
  } else if (await confirm("Start ge-bridge server now?")) {
    const child = spawn(serverExe, [], { cwd: projectDir, detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    let up = false;
    for (let i = 0; i < 20; i++) {
      await sleep(500);
      if (await serverHealthy()) {
        up = true;
        break;
      }
    }
    console.log(up ? `Server running on http://127.0.0.1:${port}/health` : "Server did not become healthy yet — check ge-bridge.exe output.");
  }
} else {
  console.log("No ge-bridge.exe next to setup. Start the server with: bun run start");
}

function findBrowser(): { exe: string; extensionsUrl: string } | null {
  if (process.platform !== "win32") return null;
  const local = process.env.LOCALAPPDATA || "";
  const candidates: Array<{ exe: string; extensionsUrl: string }> = [
    { exe: path.join(local, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"), extensionsUrl: "brave://extensions" },
    { exe: "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe", extensionsUrl: "brave://extensions" },
    { exe: path.join(local, "Google", "Chrome", "Application", "chrome.exe"), extensionsUrl: "chrome://extensions" },
    { exe: "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", extensionsUrl: "chrome://extensions" },
  ];
  return candidates.find((c) => c.exe && existsSync(c.exe)) || null;
}

if (await confirm("Open the browser extensions page so you can load the extension?")) {
  const browser = findBrowser();
  if (browser) {
    const child = spawn(browser.exe, [browser.extensionsUrl], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    console.log(`Opened ${browser.extensionsUrl}: enable Developer mode, click "Load unpacked", and select:`);
  } else {
    console.log("Open your browser extensions page, enable Developer mode, click \"Load unpacked\", and select:");
  }
  console.log(`  ${extensionDir}`);
  if (process.platform === "win32") {
    try {
      const clip = spawn("powershell.exe", ["-NoProfile", "-Command", `Set-Clipboard -Value '${extensionDir.replaceAll("'", "''")}'`], {
        stdio: "ignore",
        windowsHide: true,
      });
      clip.unref();
      console.log("Extension folder path copied to clipboard (paste into the folder picker).");
    } catch {}
  }
}

rl?.close();
console.log("");
console.log(`CLIENT_API_KEY=${clientApiKey}`);
console.log(`Port ${port}. Next: load the unpacked extension, open your signed-in Gemini Enterprise tab (reload it once), ${pluginInstalled ? "restart OpenCode to load the plugin, then pick a ge/... model." : "merge the config snippet into OpenCode, then pick ge/gemini-4-argon."}`);
