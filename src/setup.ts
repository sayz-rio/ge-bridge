import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const projectDir = path.join(import.meta.dir, "..");
const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const envDir = path.join(configHome, "ge-bridge");
const envPath = path.join(envDir, ".env");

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

mkdirSync(envDir, { recursive: true });
writeFileSync(envPath, `BRIDGE_SECRET="${bridgeSecret}"\nCLIENT_API_KEY="${clientApiKey}"\nPORT="${port}"\n`, "utf8");

const extConfigPath = path.join(projectDir, "extension", "config.js");
writeFileSync(
  extConfigPath,
  `window.__GE_BRIDGE_CONFIG__ = { baseUrl: "http://127.0.0.1:${port}", secret: "${bridgeSecret}" };\n`,
  "utf8",
);

const swConfigPath = path.join(projectDir, "extension", "sw-config.js");
writeFileSync(
  swConfigPath,
  `self.GE_BRIDGE_CONFIG = { baseUrl: "http://127.0.0.1:${port}", secret: "${bridgeSecret}" };\n`,
  "utf8",
);

console.log(`Wrote ${envPath}`);
console.log(`Wrote ${extConfigPath}`);
console.log(`CLIENT_API_KEY=${clientApiKey}`);
console.log(`Port ${port}. Next: load the unpacked extension from ${path.join(projectDir, "extension")} in Brave.`);
