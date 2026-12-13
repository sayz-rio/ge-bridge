import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
const envPath = path.join(configHome, "ge-bridge", ".env");

function readEnvFile(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (m) out[m[1]] = m[2].replace(/^"|"$/g, "").replace(/^'|'$/g, "");
  }
  return out;
}

const fileEnv = readEnvFile(envPath);
const PORT = Number(process.env.PORT || fileEnv.PORT || 47873);
const BRIDGE_SECRET = process.env.BRIDGE_SECRET || fileEnv.BRIDGE_SECRET || "";
const CLIENT_API_KEY = process.env.CLIENT_API_KEY || fileEnv.CLIENT_API_KEY || "";
if (!BRIDGE_SECRET || !CLIENT_API_KEY) {
  throw new Error(`Missing BRIDGE_SECRET/CLIENT_API_KEY in ${envPath} - run: bun run src/setup.ts`);
}

const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const MODELS = [
  { id: "auto", name: "GE Auto" },
  { id: "gemini-4-neon", name: "Gemini 4 Neon" },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
  { id: "gemini-4-argon", name: "Gemini 4 Argon" },
  { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
  { id: "gemini-3.5-flash", name: "Gemini 3.5 Flash" },
  { id: "gemini-3.1-pro-preview", name: "Gemini 3.1 Pro (Preview)" },
];
const MODEL_IDS = new Set(MODELS.map((m) => m.id));
const GE_API = "https://content-us-discoveryengine.googleapis.com";

type ToolDef = { name: string; description?: string; parameters?: unknown };
type ChatMessage = {
  role?: string;
  content?: unknown;
  name?: string;
  tool_call_id?: string;
  tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
};
type Material = {
  authorization: string | null;
  xServerToken: string | null;
  apiToken: string | null;
  configId: string | null;
  experimentIds: number[] | null;
  dataStores: string[] | null;
  capturedAt: number;
};
let material: Material | null = null;

class GeHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// ---------- extension job queue ----------

type Job = {
  id: string;
  payload: Record<string, unknown>;
  chunks: string[];
  listeners: Set<(text: string) => void>;
  resolve: (v: { status?: number }) => void;
  reject: (e: Error) => void;
  done: Promise<{ status?: number }>;
  assigned: boolean;
  nonce: string;
};

const jobQueue: Job[] = [];
const jobsById = new Map<string, Job>();
let extLastSeen = 0;
let extHasTokens = false;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: { "access-control-allow-origin": "*", "access-control-allow-private-network": "true" },
  });
}

function noContent(): Response {
  return new Response(null, {
    status: 204,
    headers: { "access-control-allow-origin": "*", "access-control-allow-private-network": "true" },
  });
}

function openAiError(message: string, status: number, type = "upstream_error"): Response {
  return jsonResponse({ error: { message, type, code: status } }, status);
}

function createJob(payload: Record<string, unknown>): Job {
  let resolve!: Job["resolve"];
  let reject!: Job["reject"];
  const done = new Promise<{ status?: number }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const job: Job = {
    id: randomUUID(),
    payload,
    chunks: [],
    listeners: new Set(),
    resolve,
    reject,
    done,
    assigned: false,
    nonce: randomUUID(),
  };
  jobsById.set(job.id, job);
  jobQueue.push(job);
  return job;
}

async function runFetchJob(
  payload: Record<string, unknown>,
  idleMs: number,
  onChunk?: (text: string) => void,
): Promise<{ text: string; status?: number }> {
  const job = createJob(payload);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectTimeout: ((e: Error) => void) | null = null;
  const timeout = new Promise<never>((_, rej) => {
    rejectTimeout = rej;
  });
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(
      () => rejectTimeout?.(new Error(`extension fetch timed out after ${Math.round(idleMs / 1000)}s idle (is the Gemini Enterprise tab open?)`)),
      Math.max(1000, idleMs),
    );
  };
  arm();
  job.listeners.add((text) => {
    arm();
    try {
      onChunk?.(text);
    } catch {}
  });
  try {
    const result = await Promise.race([job.done, timeout]);
    return { text: job.chunks.join(""), status: result.status };
  } finally {
    if (timer) clearTimeout(timer);
    jobsById.delete(job.id);
    const i = jobQueue.indexOf(job);
    if (i >= 0) jobQueue.splice(i, 1);
  }
}

// ---------- Gemini Enterprise widget client (server-side) ----------

function envelope(extra: Record<string, unknown>): Record<string, unknown> {
  return {
    configId: material?.configId || "",
    additionalParams: { token: material?.apiToken || "", origin: "ORIGIN_UNSPECIFIED" },
    ...extra,
  };
}

async function geFetch(
  pathname: string,
  bodyObj: unknown,
  timeoutMs: number,
  onRawChunk?: (text: string) => void,
): Promise<{ text: string }> {
  if (!material?.apiToken) {
    throw new Error("Gemini Enterprise auth material not captured yet - open the Gemini Enterprise tab and wait for the page to load, then retry");
  }
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-goog-api-client": "gemini-enterprise-classic/1.0.0",
  };
  if (material.authorization) headers["authorization"] = material.authorization;
  if (material.xServerToken) headers["x-server-token"] = material.xServerToken;
  try {
    const r = await runFetchJob(
      { kind: "fetch", url: GE_API + pathname, method: "POST", headers, body: JSON.stringify(bodyObj) },
      timeoutMs,
      onRawChunk,
    );
    return { text: r.text };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const m = msg.match(/HTTP (\d{3})/);
    if (m) throw new GeHttpError(Number(m[1]), `Gemini Enterprise ${pathname} failed: ${msg.slice(0, 400)}`);
    throw e;
  }
}

async function createGeSession(timeoutMs: number): Promise<string> {
  const { text } = await geFetch(
    "/v1alpha/locations/us/widgetCreateSession",
    envelope({ createSessionRequest: { session: { name: "", displayName: "" } } }),
    timeoutMs,
  );
  let name: unknown;
  try {
    name = (JSON.parse(text) as { session?: { name?: unknown } }).session?.name;
  } catch {}
  if (typeof name !== "string" || !name) throw new Error("widgetCreateSession returned no session name: " + text.slice(0, 300));
  return name;
}

type PendingAction = {
  agentName: string;
  actionName: string;
  actionInvocationId: string;
  assistAnswerName: string;
  args: Record<string, unknown>;
};

function findStringByKey(node: unknown, key: string, depth = 0): string | null {
  if (!node || typeof node !== "object" || depth > 10) return null;
  if (Array.isArray(node)) {
    for (const x of node) {
      const f = findStringByKey(x, key, depth + 1);
      if (f) return f;
    }
    return null;
  }
  const o = node as Record<string, unknown>;
  if (typeof o[key] === "string") return o[key] as string;
  for (const v of Object.values(o)) {
    const f = findStringByKey(v, key, depth + 1);
    if (f) return f;
  }
  return null;
}

function findActionParams(node: unknown, depth = 0): PendingAction | null {
  if (!node || typeof node !== "object" || depth > 10) return null;
  if (Array.isArray(node)) {
    for (const x of node) {
      const f = findActionParams(x, depth + 1);
      if (f) return f;
    }
    return null;
  }
  const o = node as Record<string, unknown>;
  if (typeof o.actionInvocationId === "string" && typeof o.actionName === "string") {
    const argsRaw = o.args && typeof o.args === "object" ? o.args : o.arguments && typeof o.arguments === "object" ? o.arguments : {};
    return {
      agentName: typeof o.agentName === "string" ? o.agentName : "root_agent",
      actionName: o.actionName,
      actionInvocationId: o.actionInvocationId,
      assistAnswerName: typeof o.assistAnswerName === "string" ? o.assistAnswerName : findStringByKey(o, "assistAnswerName") || "",
      args: argsRaw as Record<string, unknown>,
    };
  }
  for (const v of Object.values(o)) {
    const f = findActionParams(v, depth + 1);
    if (f) return f;
  }
  return null;
}

const THOUGHT_NARRATION =
  /^(I'm|I am|I'll|I will|ฉันกำลัง|กำลัง)\s*(currently|now|going to|thinking|analyzing|analysing|processing|working|focusing|ensuring|consolidating|refining|reviewing|formulating|prioritizing|prioritising|evaluating|considering|structuring|planning|determining|interpreting|checking|starting|beginning|preparing|กำลัง)\b/i;

function isThoughtStart(text: string): boolean {
  const t = text.trimStart();
  const boldHead = t.match(/^\*\*[^*\n]{1,90}\*\*/);
  if (boldHead) return THOUGHT_NARRATION.test(t.slice(boldHead[0].length).trimStart());
  const plainHead = t.match(/^[^*\n.!?:;]{3,60}\n\s*\n/);
  if (plainHead) return THOUGHT_NARRATION.test(t.slice(plainHead[0].length).trimStart());
  return /^I'm\s+(currently\s+)?(processing|analyzing|analysing|interpreting|thinking about|working through)\s+(the|your)\b/i.test(t);
}

function stripThoughtLead(text: string): string {
  let out = text;
  for (let i = 0; i < 6; i++) {
    const t = out.trimStart();
    if (!isThoughtStart(t)) break;
    const headEnd = t.indexOf("\n\n");
    if (headEnd === -1) break;
    const paraEnd = t.indexOf("\n\n", headEnd + 2);
    if (paraEnd === -1) break;
    out = t.slice(paraEnd + 2);
  }
  return out.trim() ? out : text;
}

class FrameParser {
  private buf = "";
  private sentKeys = new Set<string>();
  lastSession: string | null = null;
  lastModelInfo: unknown = null;
  pendingAction: PendingAction | null = null;
  saKeys = new Set<string>();
  keyPaths = new Set<string>();
  calls = new Map<string, { functionName: string; functionId: string; args: Record<string, unknown> }>();
  responded = new Set<string>();
  replyGroups = new Map<string, { prev: string; acc: string; decided: boolean; dropped: boolean; emitted: number }>();
  tailDebug: string[] = [];
  lastAnswerName = "";
  lastAdkAuthor = "";

  push(text: string): string[] {
    this.buf += text;
    const deltas: string[] = [];
    for (;;) {
      const start = this.buf.indexOf("{");
      if (start === -1) {
        this.buf = "";
        break;
      }
      let depth = 0;
      let inStr = false;
      let esc = false;
      let end = -1;
      for (let j = start; j < this.buf.length; j++) {
        const c = this.buf[j];
        if (inStr) {
          if (esc) esc = false;
          else if (c === "\\") esc = true;
          else if (c === '"') inStr = false;
        } else if (c === '"') inStr = true;
        else if (c === "{") depth++;
        else if (c === "}") {
          depth--;
          if (depth === 0) {
            end = j;
            break;
          }
        }
      }
      if (end === -1) {
        this.buf = this.buf.slice(start);
        break;
      }
      const raw = this.buf.slice(start, end + 1);
      this.buf = this.buf.slice(end + 1);
      let frame: { streamAssistResponse?: Record<string, unknown> };
      try {
        frame = JSON.parse(raw) as typeof frame;
      } catch {
        continue;
      }
      const collectKeys = (node: unknown, p: string, depth: number) => {
        if (depth > 6 || this.keyPaths.size > 400) return;
        if (Array.isArray(node)) {
          for (const x of node.slice(0, 3)) collectKeys(x, p + "[]", depth + 1);
          return;
        }
        if (node && typeof node === "object") {
          for (const k of Object.keys(node as Record<string, unknown>)) {
            const np = p ? `${p}.${k}` : k;
            this.keyPaths.add(np);
            collectKeys((node as Record<string, unknown>)[k], np, depth + 1);
          }
        }
      };
      collectKeys(frame, "", 0);
      const sa = frame.streamAssistResponse;
      if (!sa) continue;
      for (const k of Object.keys(sa)) this.saKeys.add(k);
      const foundAction = findActionParams(sa);
      if (foundAction) {
        if (!this.pendingAction) {
          console.log("pending action detected", { actionName: foundAction.actionName, argKeys: Object.keys(foundAction.args || {}) });
        }
        this.pendingAction = foundAction;
      }
      const sessionInfo = sa.sessionInfo as { session?: unknown } | undefined;
      if (typeof sessionInfo?.session === "string") this.lastSession = sessionInfo.session;
      if (sa.modelInfo) this.lastModelInfo = sa.modelInfo;
      const ansRec = sa.answer as { name?: unknown; adkAuthor?: unknown } | undefined;
      if (typeof ansRec?.name === "string") this.lastAnswerName = ansRec.name;
      if (typeof ansRec?.adkAuthor === "string") this.lastAdkAuthor = ansRec.adkAuthor;
      const answer = sa.answer as { replies?: Array<{ replyId?: string; createTime?: string; groundedContent?: { content?: { text?: string } } }> } | undefined;
      for (const r of answer?.replies || []) {
        const rec = r as unknown as {
          functionCall?: { functionName?: string; functionId?: string; args?: Record<string, unknown> };
          functionResponse?: { functionCallId?: string };
        };
        if (rec.functionCall?.functionId) {
          this.calls.set(rec.functionCall.functionId, {
            functionName: rec.functionCall.functionName || "",
            functionId: rec.functionCall.functionId,
            args: rec.functionCall.args || {},
          });
        }
        if (rec.functionResponse?.functionCallId) this.responded.add(rec.functionResponse.functionCallId);
        if (rec.functionCall) this.tailDebug.push(`call:${rec.functionCall.functionName || ""}:id=${rec.functionCall.functionId ? "y" : "n"}`);
        if (rec.functionResponse) {
          const fr = rec.functionResponse as unknown as { response?: unknown };
          this.tailDebug.push(
            `resp:${rec.functionResponse.functionName || ""}:cid=${rec.functionResponse.functionCallId ? "y" : "n"}:${JSON.stringify(fr.response ?? "").slice(0, 160)}`,
          );
        }
        const t = r.groundedContent?.content?.text;
        if (!t) continue;
        const gk = r.replyId ? `id:${r.replyId}` : `t:${r.createTime || ""}`;
        let g = this.replyGroups.get(gk);
        if (!g) {
          g = { prev: "", acc: "", decided: false, dropped: false, emitted: 0 };
          this.replyGroups.set(gk, g);
        }
        if (t === g.prev) continue;
        const deltaText = t.startsWith(g.prev) ? t.slice(g.prev.length) : t;
        g.prev = t;
        g.acc += deltaText;
        if (g.dropped) continue;
        if (!g.decided) {
          if (isThoughtStart(g.acc)) {
            g.dropped = true;
            g.decided = true;
            continue;
          }
          if (g.acc.length < 80) continue;
          g.decided = true;
        }
        if (g.emitted < g.acc.length) {
          deltas.push(g.acc.slice(g.emitted));
          g.emitted = g.acc.length;
        }
      }
    }
    return deltas;
  }

  flush(): string[] {
    const out: string[] = [];
    for (const g of this.replyGroups.values()) {
      if (g.dropped || g.emitted >= g.acc.length) continue;
      if (!g.decided && isThoughtStart(g.acc)) {
        g.dropped = true;
        continue;
      }
      out.push(g.acc.slice(g.emitted));
      g.emitted = g.acc.length;
      g.decided = true;
    }
    return out;
  }

  derivePending(): PendingAction | null {
    const unmatched = [...this.calls.values()].filter((c) => !this.responded.has(c.functionId));
    const allCalls = [...this.calls.values()];
    const last = unmatched[unmatched.length - 1] || allCalls[allCalls.length - 1];
    if (!last) return null;
    return {
      agentName: this.lastAdkAuthor || "root_agent",
      actionName: last.functionName,
      actionInvocationId: last.functionId,
      assistAnswerName: this.lastAnswerName || "",
      args: last.args,
    };
  }
}

function logFrameKeysIfTail(answerText: string, parser: FrameParser, where: string) {
  if (!/Please confirm|human confirmation/i.test(answerText)) return;
  try {
    const dir = path.join(configHome, "ge-bridge", "logs");
    mkdirSync(dir, { recursive: true });
    appendFileSync(
      path.join(dir, "frames.log"),
      JSON.stringify({
        ts: new Date().toISOString(),
        where,
        pendingAction: parser.pendingAction
          ? { actionName: parser.pendingAction.actionName, actionInvocationId: parser.pendingAction.actionInvocationId }
          : null,
        frames: parser.tailDebug.slice(-40),
        keys: [...parser.keyPaths].slice(0, 250),
      }) + "\n",
      "utf8",
    );
  } catch {}
}

async function streamAssist(args: {
  sessionName: string;
  text: string;
  modelId: string | null;
  timeoutMs: number;
  onDelta?: (t: string) => void;
}): Promise<{ answerText: string; sessionName: string }> {
  const sar: Record<string, unknown> = {
    session: args.sessionName,
    query: { parts: [{ text: args.text }] },
    filter: "",
    fileIds: [],
    answerGenerationMode: "NORMAL",
    toolsSpec: {
      vertexAiSearchSpec: { dataStoreSpecs: (material?.dataStores || []).map((ds) => ({ dataStore: ds })) },
      toolRegistry: "default_tool_registry",
    },
    languageCode: "en-US",
    userMetadata: { timeZone: TIME_ZONE },
    assistSkippingMode: "REQUEST_ASSIST",
  };
  if (args.modelId) sar.assistGenerationConfig = { modelId: args.modelId };
  const body = envelope({ streamAssistRequest: sar, experimentIdsForLogging: material?.experimentIds || [] });
  const parser = new FrameParser();
  let answer = "";
  await geFetch("/v1alpha/locations/us/widgetStreamAssist", body, args.timeoutMs, (raw) => {
    for (const d of parser.push(raw)) {
      answer += d;
      args.onDelta?.(d);
    }
  });
  for (const d of parser.flush()) {
    answer += d;
    args.onDelta?.(d);
  }
  if (!parser.pendingAction && /Please confirm|human confirmation/i.test(answer)) parser.pendingAction = parser.derivePending();
  logFrameKeysIfTail(answer, parser, "streamAssist");
  return { answerText: stripThoughtLead(answer), sessionName: parser.lastSession || args.sessionName, pendingAction: parser.pendingAction, frameKeys: [...parser.saKeys] };
}

async function streamAssistConfirm(
  pending: { sessionName: string; action: PendingAction },
  idleMs: number,
  onDelta?: (t: string) => void,
): Promise<{ answerText: string; sessionName: string; pendingAction: PendingAction | null; frameKeys: string[] }> {
  const body = envelope({
    streamAssistRequest: {
      session: pending.sessionName,
      query: { parts: [{ text: "Action Confirmed" }] },
      filter: "",
      fileIds: [],
      assistSkippingMode: "REQUEST_ASSIST",
      actionExecutionParams: pending.action,
      answerGenerationMode: "NORMAL",
      agentsSpec: {},
      toolsSpec: {
        vertexAiSearchSpec: { dataStoreSpecs: (material?.dataStores || []).map((ds) => ({ dataStore: ds })) },
        toolRegistry: "default_tool_registry",
      },
      languageCode: "en-US",
      userMetadata: { timeZone: TIME_ZONE },
    },
    experimentIdsForLogging: material?.experimentIds || [],
  });
  const parser = new FrameParser();
  let answer = "";
  await geFetch("/v1alpha/locations/us/widgetStreamAssist", body, idleMs, (raw) => {
    for (const d of parser.push(raw)) {
      answer += d;
      onDelta?.(d);
    }
  });
  for (const d of parser.flush()) {
    answer += d;
    onDelta?.(d);
  }
  if (!parser.pendingAction && /Please confirm|human confirmation/i.test(answer)) parser.pendingAction = parser.derivePending();
  logFrameKeysIfTail(answer, parser, "streamAssistConfirm");
  return { answerText: stripThoughtLead(answer), sessionName: parser.lastSession || pending.sessionName, pendingAction: parser.pendingAction, frameKeys: [...parser.saKeys] };
}

// ---------- OpenAI message handling ----------

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 32);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => {
        if (typeof p === "string") return p;
        if (p && typeof p === "object") {
          const o = p as Record<string, unknown>;
          if (typeof o.text === "string") return o.text;
          if (o.type === "image_url" || o.type === "input_image") return "[image attached - not forwarded]";
        }
        return "";
      })
      .join("");
  }
  return content == null ? "" : String(content);
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

function flattenMessages(messages: ChatMessage[]): string[] {
  const toolNames = new Map<string, string>();
  return messages.map((m) => {
    const role = m.role || "user";
    const text = contentText(m.content);
    const callsXml = (m.tool_calls || [])
      .map((c) => {
        if (c.function?.name && m.tool_calls) {
          const idx = m.tool_calls.indexOf(c);
          void idx;
        }
        return `<tool_call>${JSON.stringify({ name: c.function?.name ?? "", arguments: safeParse(c.function?.arguments ?? "{}") })}</tool_call>`;
      })
      .join("");
    if (m.tool_calls) {
      for (const c of m.tool_calls) {
        const rec = c as unknown as { id?: string; function?: { name?: string } };
        if (rec.id && rec.function?.name) toolNames.set(rec.id, rec.function.name);
      }
    }
    if (role === "system") return `[System]\n${text}`;
    if (role === "assistant") {
      const body = [text, callsXml].filter(Boolean).join("\n");
      return `[Assistant]\n${body}`;
    }
    if (role === "tool") {
      const label = m.name || (m.tool_call_id ? toolNames.get(m.tool_call_id) : undefined) || "tool";
      return `[Tool result (${label})]\n${text}\nUse this result to continue the user's original task.`;
    }
    return text;
  });
}

function buildToolsPrompt(tools: ToolDef[], toolChoice?: unknown): string {
  const docs = tools.map((t) => `- ${t.name}: ${t.description ?? ""}\n  arguments schema: ${JSON.stringify(t.parameters ?? {})}`).join("\n");
  const example = tools[0]?.name ?? "tool_name";
  let prompt =
    `You have access to these tools:\n${docs}\n\n` +
    `To call one, respond with ONLY this and nothing else, replacing "name" with the exact tool name ` +
    `(e.g. "${example}") and "arguments" with an object matching that tool's arguments schema:\n` +
    `<tool_call>{"name": "${example}", "arguments": {...}}</tool_call>\n` +
    `Never omit the "name" and "arguments" keys. To call multiple tools in one reply, emit one ` +
    `<tool_call>...</tool_call> tag per call, back to back. If no tool is needed, just answer normally.`;
  if (toolChoice === "required") prompt += `\nYou MUST call one of the tools in your next reply.`;
  else if (toolChoice && typeof toolChoice === "object") {
    const name = (toolChoice as { function?: { name?: string } }).function?.name;
    if (name) prompt += `\nYou MUST call the tool "${name}" in your next reply.`;
  }
  return prompt;
}

const TOOL_CALL_TAG = /<tool_call>([\s\S]*?)<\/tool_call>/g;

function extractToolCalls(text: string, tools: ToolDef[]): Array<{ name: string; arguments: unknown }> {
  const calls: Array<{ name: string; arguments: unknown }> = [];
  for (const match of text.matchAll(TOOL_CALL_TAG)) {
    if (!match[1]) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (parsed && typeof parsed === "object" && "name" in parsed && "arguments" in parsed) {
      const p = parsed as { name: unknown; arguments: unknown };
      if (typeof p.name === "string" && tools.some((t) => t.name === p.name)) {
        calls.push({ name: p.name, arguments: p.arguments });
      }
    } else if (tools.length === 1 && parsed && typeof parsed === "object") {
      calls.push({ name: tools[0].name, arguments: parsed });
    }
  }
  return calls;
}

function toolCallErrors(text: string, tools: ToolDef[]): string[] {
  const errors: string[] = [];
  let sawTag = false;
  for (const match of text.matchAll(TOOL_CALL_TAG)) {
    sawTag = true;
    if (!match[1]) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      errors.push(`not valid JSON: ${match[1].slice(0, 200)}`);
      continue;
    }
    const obj = (parsed ?? {}) as { name?: unknown; arguments?: unknown };
    if (typeof obj.name !== "string" || !("arguments" in obj)) {
      if (tools.length === 1) continue;
      errors.push(`missing "name"/"arguments" keys: ${match[1].slice(0, 200)}`);
    } else if (!tools.some((t) => t.name === obj.name)) {
      errors.push(`unknown tool name "${String(obj.name)}"`);
    }
  }
  if (!sawTag && text.includes("<tool_call")) errors.push("unterminated <tool_call> tag");
  return errors;
}

function normalizeTools(raw: unknown): ToolDef[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolDef[] = [];
  for (const t of raw) {
    const rec = t as { function?: ToolDef; name?: string };
    if (rec.function?.name) out.push(rec.function);
    else if (rec.name) out.push(rec as ToolDef);
  }
  return out;
}

const CONFIRM_TAIL = /Please confirm the parameters of the action|human confirmation is required/i;
const pendingConfirms = new Map<string, { sessionName: string; action: PendingAction; createdAt: number }>();

function parseConfirmAnswer(text: string): boolean {
  const t = text.toLowerCase();
  const seg = t.includes("=") ? t.slice(t.lastIndexOf("=") + 1) : t;
  const cancelWords = /cancel|ยกเลิก|ปฏิเสธ/;
  const confirmWords = /execute|confirm|ดำเนินการ|ยืนยัน|ตกลง/;
  if (cancelWords.test(seg)) return false;
  if (confirmWords.test(seg)) return true;
  if (cancelWords.test(t)) return false;
  return confirmWords.test(t);
}

function makeConfirmQuestion(action: PendingAction): { questions: Array<{ question: string; header: string; options: Array<{ label: string; description: string }>; multiple: boolean }> } {
  const range = typeof action.args?.range === "string" ? action.args.range : "";
  const shortName = action.actionName.replace(/^custom_mcp_\d+_agent__/, "").replace(/_/g, " ");
  return {
    questions: [
      {
        question: `Gemini Enterprise wants to run this action: ${shortName}${range ? ` (${range})` : ""}. Choose Confirm to continue.`,
        header: "GE Action",
        options: [
          { label: "Confirm (Recommended)", description: "Confirm and run this action" },
          { label: "Cancel", description: "Cancel this action" },
        ],
        multiple: false,
      },
    ],
  };
}

type SessionState = { sessionName: string; sentTexts: string[]; lastUsed: number };
const sessions = new Map<string, SessionState>();

function storeSession(key: string, state: SessionState) {
  sessions.set(key, state);
  while (sessions.size > 20) {
    let oldestKey: string | null = null;
    let oldest = Infinity;
    for (const [k, v] of sessions) {
      if (v.lastUsed < oldest) {
        oldest = v.lastUsed;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    sessions.delete(oldestKey);
  }
}

async function handleChat(req: Request): Promise<Response> {
  const auth = req.headers.get("authorization") || "";
  if (CLIENT_API_KEY && auth !== `Bearer ${CLIENT_API_KEY}`) {
    return openAiError("invalid bridge API key", 401, "invalid_api_key");
  }
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return openAiError("request body must be JSON", 400, "invalid_request_error");
  }
  const messages = (Array.isArray(body.messages) ? body.messages : []) as ChatMessage[];
  if (!messages.length) return openAiError("messages is required", 400, "invalid_request_error");

  const rawModel = String(body.model || "auto").replace(/^ge\//, "").replace(/^gemini-enterprise\//, "");
  const modelId = rawModel === "gemini-enterprise-vertex" ? "auto" : rawModel;
  if (!MODEL_IDS.has(modelId)) {
    return openAiError(`unknown model "${String(body.model)}"; available: ${[...MODEL_IDS].join(", ")}`, 404, "model_not_found");
  }
  const tools = normalizeTools(body.tools);
  const qTool = tools.find((t) => t.name === "question");
  const stream = body.stream === true;
  const completionId = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const deadline = Date.now() + 240_000;
  const fetchIdle = () => (stream ? 120_000 : Math.max(5000, Math.min(120_000, deadline - Date.now())));

  let texts = flattenMessages(messages);
  const confirmToolMsg = messages.find((m) => m.role === "tool" && m.tool_call_id && pendingConfirms.has(m.tool_call_id));
  const confirmPendingInfo = confirmToolMsg?.tool_call_id ? pendingConfirms.get(confirmToolMsg.tool_call_id) : undefined;
  let confirmDecision = false;
  if (confirmToolMsg && confirmPendingInfo) {
    const answerText = contentText(confirmToolMsg.content);
    confirmDecision = parseConfirmAnswer(answerText);
    console.log("popup answer", { callId: confirmToolMsg.tool_call_id, decision: confirmDecision, answerHead: answerText.slice(0, 300) });
    pendingConfirms.delete(confirmToolMsg.tool_call_id!);
    if (!confirmDecision) {
      const idx = messages.indexOf(confirmToolMsg);
      texts[idx] =
        "[System] User declined the pending Gemini Enterprise action in OpenCode. Do not execute the declined action. Continue with an alternative or stop.";
    }
  }
  texts = texts.filter((t) => !t.startsWith("[System]"));
  const systemText = "";
  const firstUser = texts.find((t) => !t.startsWith("[System]") && !t.startsWith("[Assistant]") && !t.startsWith("[Tool result")) || "";
  const sessionKey = sha(`${modelId}\0${systemText}\0${firstUser}`);

  let reused: SessionState | undefined = sessions.get(sessionKey);
  let delta: string[] = texts;
  if (reused && reused.sentTexts.every((t, i) => texts[i] === t)) {
    const d = texts.slice(reused.sentTexts.length);
    if (d.length) delta = d;
    else reused = undefined;
  } else {
    reused = undefined;
  }

  const toolsPrompt = tools.length ? buildToolsPrompt(tools, body.tool_choice) : "";

  const geModelId = modelId === "auto" ? null : modelId;

  type AttemptResult = { answerText: string; sessionName: string; pendingAction?: PendingAction | null; frameKeys?: string[] };
  async function attempt(sess: string | null, deltaTexts: string[], onDelta?: (t: string) => void): Promise<AttemptResult> {
    let sessionName = sess;
    if (!sessionName) sessionName = await createGeSession(fetchIdle());
    const prefix = !sess && toolsPrompt ? toolsPrompt + "\n\n" : "";
    return streamAssist({ sessionName, text: prefix + deltaTexts.join("\n\n"), modelId: geModelId, timeoutMs: fetchIdle(), onDelta });
  }

  async function runWithInvalidation(onDelta?: (t: string) => void): Promise<AttemptResult> {
    try {
      return await attempt(reused ? reused.sessionName : null, delta, onDelta);
    } catch (e) {
      if (e instanceof GeHttpError && reused) {
        sessions.delete(sessionKey);
        return await attempt(null, texts, onDelta);
      }
      throw e;
    }
  }

  async function runTurn(onDelta?: (t: string) => void): Promise<AttemptResult> {
    if (confirmToolMsg && confirmDecision && confirmPendingInfo) {
      return streamAssistConfirm(confirmPendingInfo, fetchIdle(), onDelta);
    }
    return runWithInvalidation(onDelta);
  }

  function syntheticAssistant(finalText: string, calls: Array<{ name: string; arguments: unknown }>): string {
    if (calls.length) {
      return flattenMessages([
        {
          role: "assistant",
          content: null,
          tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
        },
      ])[0];
    }
    return `[Assistant]\n${finalText}`;
  }

  function finishSession(result: AttemptResult, finalText: string, calls: Array<{ name: string; arguments: unknown }>) {
    storeSession(sessionKey, {
      sessionName: result.sessionName,
      sentTexts: [...texts, syntheticAssistant(finalText, calls)],
      lastUsed: Date.now(),
    });
  }

  const correctionText = (errs: string[]) =>
    `Your previous <tool_call> was invalid:\n${errs.join("\n")}\nEmit a corrected <tool_call>{"name": ..., "arguments": ...} tag, or answer normally if no tool is needed.`;

  if (!stream) {
    try {
      let result = await runTurn();
      let calls = tools.length ? extractToolCalls(result.answerText, tools) : [];
      if (tools.length && !calls.length) {
        const errs = toolCallErrors(result.answerText, tools);
        if (errs.length) {
          const retry = await streamAssist({
            sessionName: result.sessionName,
            text: correctionText(errs),
            modelId: geModelId,
            timeoutMs: fetchIdle(),
          });
          result = { answerText: retry.answerText, sessionName: retry.sessionName, pendingAction: retry.pendingAction, frameKeys: retry.frameKeys };
          calls = extractToolCalls(result.answerText, tools);
        }
      }
      if (!calls.length && result.pendingAction && qTool) {
        const callId = `call_${randomUUID().slice(0, 24)}`;
        pendingConfirms.set(callId, { sessionName: result.sessionName, action: result.pendingAction, createdAt: Date.now() });
        calls = [{ name: qTool.name, arguments: makeConfirmQuestion(result.pendingAction), id: callId }];
      } else if (!calls.length && CONFIRM_TAIL.test(result.answerText)) {
        console.log("confirmation tail without pendingAction", { frameKeys: result.frameKeys });
      }
      finishSession(result, result.answerText, calls);
      const message: Record<string, unknown> = calls.length
        ? {
            role: "assistant",
            content: null,
            tool_calls: calls.map((call) => ({
              id: (call as { id?: string }).id || `call_${randomUUID().slice(0, 24)}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            })),
          }
        : { role: "assistant", content: result.answerText };
      return jsonResponse({
        id: completionId,
        object: "chat.completion",
        created,
        model: body.model,
        choices: [{ index: 0, message, finish_reason: calls.length ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    } catch (err) {
      return openAiError(err instanceof Error ? err.message : String(err), err instanceof GeHttpError ? err.status : 503);
    }
  }

  // streaming
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const streamBody = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const sendRaw = (s: string) => {
    try {
      controller?.enqueue(encoder.encode(s));
    } catch {}
  };
  const send = (obj: unknown) => sendRaw(`data: ${JSON.stringify(obj)}\n\n`);
  const baseChunk = (deltaObj: Record<string, unknown>, finish: string | null = null) => ({
    id: completionId,
    object: "chat.completion.chunk",
    created,
    model: body.model,
    choices: [{ index: 0, delta: deltaObj, finish_reason: finish }],
  });

  const emitter = {
    attemptFull: "",
    emitted: 0,
    holding: false,
    reset() {
      this.attemptFull = "";
      this.emitted = 0;
      this.holding = false;
    },
    feed(delta: string) {
      this.attemptFull += delta;
      if (!tools.length) {
        send(baseChunk({ content: delta }));
        this.emitted = this.attemptFull.length;
        return;
      }
      if (this.holding) return;
      const tail = this.attemptFull.slice(this.emitted);
      const idx = tail.indexOf("<tool_call");
      if (idx === -1) {
        if (tail.length > 12) {
          const emit = tail.slice(0, -12);
          send(baseChunk({ content: emit }));
          this.emitted += emit.length;
        }
      } else {
        if (idx > 0) send(baseChunk({ content: tail.slice(0, idx) }));
        this.emitted += idx;
        this.holding = true;
      }
    },
    flushTail() {
      const tail = this.attemptFull.slice(this.emitted);
      if (tail) send(baseChunk({ content: tail }));
      this.emitted = this.attemptFull.length;
    },
  };

  (async () => {
    const ping = setInterval(() => sendRaw(": ping\n\n"), 10_000);
    try {
      send(baseChunk({ role: "assistant", content: "" }));
      let result = await runTurn((t) => emitter.feed(t));
      let calls = tools.length ? extractToolCalls(emitter.attemptFull, tools) : [];
      if (tools.length && !calls.length) {
        const errs = toolCallErrors(emitter.attemptFull, tools);
        if (errs.length) {
          emitter.reset();
          const retry = await streamAssist({
            sessionName: result.sessionName,
            text: correctionText(errs),
            modelId: geModelId,
            timeoutMs: fetchIdle(),
            onDelta: (t) => emitter.feed(t),
          });
          result = { answerText: retry.answerText, sessionName: retry.sessionName, pendingAction: retry.pendingAction, frameKeys: retry.frameKeys };
          calls = extractToolCalls(emitter.attemptFull, tools);
        }
      }
      if (!calls.length && result.pendingAction && qTool) {
        emitter.flushTail();
        const callId = `call_${randomUUID().slice(0, 24)}`;
        pendingConfirms.set(callId, { sessionName: result.sessionName, action: result.pendingAction, createdAt: Date.now() });
        calls = [{ name: qTool.name, arguments: makeConfirmQuestion(result.pendingAction), id: callId }];
      } else if (!calls.length && CONFIRM_TAIL.test(emitter.attemptFull)) {
        console.log("confirmation tail without pendingAction", { frameKeys: result.frameKeys });
      }
      finishSession(result, emitter.attemptFull, calls);
      if (calls.length) {
        calls.forEach((call, i) => {
          send(baseChunk({ tool_calls: [{ index: i, id: (call as { id?: string }).id || `call_${randomUUID().slice(0, 24)}`, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }));
        });
        send(baseChunk({}, "tool_calls"));
      } else {
        emitter.flushTail();
        send(baseChunk({}, "stop"));
      }
    } catch (err) {
      send({ error: { message: err instanceof Error ? err.message : String(err), type: "upstream_error" } });
    } finally {
      clearInterval(ping);
      sendRaw("data: [DONE]\n\n");
      try {
        controller?.close();
      } catch {}
    }
  })();

  return new Response(streamBody, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "access-control-allow-origin": "*", "access-control-allow-private-network": "true" },
  });
}

// ---------- extension endpoints ----------

function checkBridgeSecret(req: Request): boolean {
  return req.headers.get("x-bridge-secret") === BRIDGE_SECRET;
}

async function handlePoll(req: Request): Promise<Response> {
  if (!checkBridgeSecret(req)) return jsonResponse({ error: "bad bridge secret" }, 401);
  extLastSeen = Date.now();
  extHasTokens = req.headers.get("x-ge-has-tokens") === "1";
  const waitMs = Math.min(Number(new URL(req.url).searchParams.get("wait") || 25) * 1000, 30000);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (req.signal?.aborted) return noContent();
    const job = jobQueue.find((j) => !j.assigned);
    if (job) {
      job.assigned = true;
      return jsonResponse({ id: job.id, nonce: job.nonce, ...job.payload });
    }
    await sleep(250);
  }
  return noContent();
}

async function handleJobUpdate(req: Request, id: string, kind: "chunk" | "done" | "error"): Promise<Response> {
  if (!checkBridgeSecret(req)) return jsonResponse({ error: "bad bridge secret" }, 401);
  extLastSeen = Date.now();
  const job = jobsById.get(id);
  if (!job) return jsonResponse({ error: "unknown job" }, 404);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (String(body.nonce || "") !== job.nonce) return jsonResponse({ error: "bad nonce" }, 403);
  if (kind === "chunk") {
    const text = String(body.text || "");
    if (text) {
      job.chunks.push(text);
      for (const fn of job.listeners) {
        try {
          fn(text);
        } catch {}
      }
    }
  } else if (kind === "done") {
    job.resolve({ status: typeof body.status === "number" ? body.status : undefined });
  } else {
    job.reject(new Error(`extension fetch failed: ${String(body.message || "unknown")}`));
  }
  return jsonResponse({ ok: true });
}

async function handleCapture(req: Request): Promise<Response> {
  if (!checkBridgeSecret(req)) return jsonResponse({ error: "bad bridge secret" }, 401);
  extLastSeen = Date.now();
  const body = (await req.json().catch(() => ({}))) as { material?: Record<string, unknown> };
  const m = body.material;
  if (m && typeof m === "object") {
    if (typeof m.apiToken !== "string" || !m.apiToken) {
      if (material?.apiToken) return jsonResponse({ ok: true, ignored: true });
    }
    material = {
      authorization: typeof m.authorization === "string" ? m.authorization : null,
      xServerToken: typeof m.xServerToken === "string" ? m.xServerToken : null,
      apiToken: typeof m.apiToken === "string" ? m.apiToken : null,
      configId: typeof m.configId === "string" ? m.configId : null,
      experimentIds: Array.isArray(m.experimentIds) ? (m.experimentIds as number[]) : null,
      dataStores: Array.isArray(m.dataStores) ? (m.dataStores as unknown[]).map(String) : null,
      capturedAt: Date.now(),
    };
    console.log("capture updated", {
      hasAuth: !!material.authorization,
      hasToken: !!material.apiToken,
      experiments: material.experimentIds?.length || 0,
      dataStores: material.dataStores?.length || 0,
    });
  }
  return jsonResponse({ ok: true });
}

Bun.serve({
  hostname: "127.0.0.1",
  port: PORT,
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      if (p.startsWith("/ext/")) console.log(new Date().toISOString(), req.method, p);
      if (req.method === "OPTIONS") {
        return new Response(null, {
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-headers": "*",
            "access-control-allow-methods": "GET,POST,OPTIONS",
            "access-control-allow-private-network": "true",
          },
        });
      }
      if (p === "/health" && req.method === "GET") {
        return jsonResponse({
          ok: true,
          service: "ge-bridge",
          port: PORT,
          extensionConnected: Date.now() - extLastSeen < 40_000,
          extensionHasTokens: extHasTokens,
          hasMaterial: !!material?.apiToken,
          materialAgeMs: material ? Date.now() - material.capturedAt : null,
          lastSeenAgoMs: extLastSeen ? Date.now() - extLastSeen : null,
          queuedJobs: jobQueue.filter((j) => !j.assigned).length,
        });
      }
      if (p === "/v1/models" && req.method === "GET") {
        return jsonResponse({
          object: "list",
          data: MODELS.map((m) => ({ id: m.id, object: "model", owned_by: "gemini-enterprise" })),
        });
      }
      if (p === "/v1/chat/completions" && req.method === "POST") return await handleChat(req);
      if (p === "/ext/poll" && req.method === "GET") return await handlePoll(req);
      if (p === "/ext/capture" && req.method === "POST") return await handleCapture(req);
      const m = p.match(/^\/ext\/jobs\/([^/]+)\/(chunk|done|error)$/);
      if (m && req.method === "POST") return await handleJobUpdate(req, m[1], m[2] as "chunk" | "done" | "error");
      return new Response("Not found", { status: 404 });
    } catch (err) {
      console.error("request failed:", err);
      return openAiError(err instanceof Error ? err.message : String(err), 500);
    }
  },
});

console.log(`ge-bridge listening on http://127.0.0.1:${PORT}`);
console.log(`env: ${envPath}`);
