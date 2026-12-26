// starter-slice1/extensions/xh-suggest/testKit.ts
// Shared by the tests of this extension: a fake Pi with one session, and prediction requests that answer on cue.
// Every start gets its own agent folder; the user's is never touched.

import { after } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createXhSuggest, type SuggestDeps } from "./index.ts";

const roots: string[] = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

export function newRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xh-suggest-"));
  roots.push(root);
  return root;
}

export const MODEL = { id: "deepseek-flash", provider: "deepseek", name: "DeepSeek Flash", api: "openai-completions", reasoning: true, contextWindow: 128000, maxTokens: 8192 };
export const OTHER_MODEL = { ...MODEL, id: "model-x", provider: "other", name: "Other Model X", reasoning: false };
export const USAGE = { input: 120, output: 4, cacheRead: 1000, cacheWrite: 0, totalTokens: 1124, cost: { input: 0.000036, output: 0.000004, cacheRead: 0.000006, cacheWrite: 0, total: 0.000046 } };
const TOOLS = ["read", "bash"].map((name) => ({ name, description: name, parameters: { type: "object", properties: {} } }));

// --- Settings files ---

export const valuesFile = (root: string) => path.join(root, "xh-config", "xh-suggest.json");
export const readValues = (root: string) => JSON.parse(fs.readFileSync(valuesFile(root), "utf8"));
export const readSchema = (root: string) => JSON.parse(fs.readFileSync(path.join(root, "xh-config", "xh-suggest.schema.json"), "utf8"));

let writes = 0;
/** Every write gets a new modification time: that is what the extension looks at before it reads again. */
export function writeValues(root: string, values: Record<string, unknown>): void {
  const file = valuesFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ values, updatedAt: 111 }), "utf8");
  const when = new Date(Date.now() + ++writes * 5000);
  fs.utimesSync(file, when, when);
}

// --- What Pi has written to the session ---

const entry = (id: string, timestamp: number, rest: any) => ({ id, parentId: null, timestamp: new Date(timestamp).toISOString(), ...rest });
const messageEntry = (id: string, timestamp: number, message: any) => entry(id, timestamp, { type: "message", message: { ...message, timestamp } });

export const userEntry = (id: string, text: string, timestamp = 1000) => messageEntry(id, timestamp, { role: "user", content: [{ type: "text", text }] });

export const assistantEntry = (id: string, { text = "修好了", stopReason = "stop", timestamp = 2000 } = {}) =>
  messageEntry(id, timestamp, { role: "assistant", content: [{ type: "text", text }], api: MODEL.api, provider: MODEL.provider, model: MODEL.id, usage: USAGE, stopReason });

export const toolResultEntry = (id: string, toolName: string, details: any, text = "result", timestamp = 1500) =>
  messageEntry(id, timestamp, { role: "toolResult", toolCallId: "call-" + id, toolName, content: [{ type: "text", text }], details, isError: false });

export const customMessageEntry = (id: string, customType: string, details: any, content = "") => entry(id, 1600, { type: "custom_message", customType, content, display: true, details });

export const customEntry = (id: string, customType: string, data: any) => entry(id, 1700, { type: "custom", customType, data });

export const normalBranch = () => [userEntry("u1", "把测试修好"), assistantEntry("a1")];

// --- The prediction request ---

/** Ends once the gate opens; without a gate, at once. */
export async function* textStream(text: string, { model = MODEL, gate }: { model?: typeof MODEL; gate?: Promise<void> } = {}) {
  if (text) yield { type: "text_delta", delta: text };
  await gate;
  const content = text ? [{ type: "text", text }] : [];
  yield { type: "done", reason: "stop", message: { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, usage: USAGE, stopReason: "stop", timestamp: 3000 } };
}

export async function* errorStream(errorMessage: string) {
  yield { type: "error", reason: "error", error: { errorMessage } };
}

export function newGate() {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => { open = resolve; });
  return { gate, open };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await new Promise((resolve) => setImmediate(resolve));
}

// --- The extension, loaded into a fake Pi ---

export interface StartOptions {
  /** What the user has set. Predicts at once unless told otherwise; null writes no settings file. */
  values?: Record<string, unknown> | null;
  root?: string;
  /** null: Pi cannot give the branch. */
  branch?: any[] | null;
  sessionId?: string;
  stream?: (callNumber: number) => AsyncIterable<any>;
  registry?: Record<string, unknown>;
  deps?: SuggestDeps;
}

export function start(options: StartOptions = {}) {
  const root = options.root ?? newRoot();
  const branch: any[] | null = options.branch === undefined ? normalBranch() : options.branch;
  if (options.values !== null) writeValues(root, { delaySeconds: 0, ...options.values });

  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const commands = new Map<string, any>();
  const usage: any[] = [];
  let onTerminal: (payload: unknown) => void = () => {};
  const pi: any = {
    on: (name: string, handler: any) => handlers.set(name, handler),
    events: { on: (_channel: string, handler: any) => { onTerminal = handler; return () => {}; } },
    registerCommand: (name: string, command: any) => commands.set(name, command),
    appendUsage: (record: any) => usage.push(record),
  };

  const calls: Array<{ model: any; context: any; options: any }> = [];
  const finds: string[] = [];
  const notifications: string[] = [];
  const statuses: Record<string, string> = {};
  const newCtx = (sessionId: string): any => ({
    cwd: "X:\\proj",
    model: MODEL,
    modelRegistry: {
      streamSimple(model: any, context: any, requestOptions: any) {
        calls.push({ model, context, options: requestOptions });
        return options.stream ? options.stream(calls.length) : textStream("提交");
      },
      find(provider: string, id: string) {
        finds.push(provider + "/" + id);
        return provider === OTHER_MODEL.provider && id === OTHER_MODEL.id ? OTHER_MODEL : undefined;
      },
      ...options.registry,
    },
    sessionManager: { getBranch: () => branch, getSessionId: () => sessionId },
    ui: { notify: (message: string) => notifications.push(message), setStatus: (key: string, value: string) => { statuses[key] = value; } },
    isIdle: () => true,
    getSystemPrompt: () => "",
  });

  const logs: string[] = [];
  createXhSuggest(pi, { piAgentRoot: root, env: {}, debugLog: (message) => logs.push(message), ...options.deps });

  const ctx = newCtx(options.sessionId ?? "session-1");
  const emit = async (name: string, event: any = {}, target = ctx) => {
    await handlers.get(name)!({ type: name, ...event }, target);
    await flush();
  };
  const nextDir = path.join(root, "xh-suggest", "next");
  const file = path.join(nextDir, "session-1.json");

  /** The main conversation sends its request, which already carries everything but the reply. */
  const request = () => emit("context_with_system", {
    messages: [{ role: "system", content: "MAIN SYSTEM PROMPT", sections: { tools: "TOOL SECTION", extra: "EXTRA SECTION" }, toolsAdded: TOOLS, timestamp: 0 }, (branch ?? normalBranch())[0].message],
  });
  const reply = () => emit("message_end", { message: (branch ?? normalBranch()).findLast((item: any) => item.message?.role === "assistant")?.message });
  const settle = (event: any = {}, target = ctx) => emit("agent_settled", { aborted: false, ...event }, target);

  return {
    root, nextDir, branch: branch as any[], ctx, newCtx, calls, finds, usage, logs, notifications, statuses, emit, flush, request, reply, settle,
    async finishTurn(event: any = {}) {
      await request();
      await reply();
      await settle(event);
    },
    terminal: (task: any) => onTerminal({ schema_version: "pi-background-tasks.extension-terminal.v1", task }),
    command: async (args: string) => { await commands.get("suggest").handler(args, ctx); },
    /** The prediction on disk, or null. */
    saved: (): any => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null),
  };
}
