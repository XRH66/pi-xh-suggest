// starter-slice1/extensions/xh-suggest/xhConfig.batch7.test.ts
// Batch 7 tests: xh-config resolution/fallback, legacy compatibility, /suggest writes,
// schema + model options, mtime reload, delaySeconds wait/cancel, specified-model requests,
// unavailable-model skip, and configurable maxChars.
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createXhSuggest } from "./index.ts";
import { RECENT_HISTORY_TURNS, TOOL_RESULT_MAX_CHARS } from "./sessionBranch.ts";
import { filterSuggestion, NEXT_PROMPT_INSTRUCTION, XH_SUGGEST_SHORT_SYSTEM_PROMPT } from "./suggestionText.ts";
import { buildSettingsSchema, resolveSettings, settingsPaths } from "./extensionSettings.ts";
import { FOLLOW_SESSION_OPTION, modelOptionsFromRegistry, readLegacyEnabled, suggestSettings, type XhSuggestValues } from "./xhConfig.ts";

const XH_SUGGEST_DEFAULTS: XhSuggestValues = { enabled: true, model: "", maxChars: 50, delaySeconds: 2, timeoutSeconds: 8 };
const xhSuggestConfigPaths = (root: string) => settingsPaths(root, "xh-suggest");
const resolveXhSuggestConfig = (options: { piAgentRoot: string; env: Record<string, string>; log?: (message: string) => void }) =>
  resolveSettings<XhSuggestValues>(suggestSettings([]), {
    ...options,
    legacyValue: (key) => (key === "enabled" ? readLegacyEnabled(path.join(options.piAgentRoot, "xh-suggest.json")) : undefined),
  });

const TEST_MODEL = {
  id: "deepseek-flash",
  provider: "deepseek",
  name: "DeepSeek Flash",
  api: "openai-completions",
  reasoning: true,
  contextWindow: 128000,
  maxTokens: 8192,
};

const OTHER_MODEL = {
  id: "model-x",
  provider: "other",
  name: "Other Model X",
  api: "openai-completions",
  reasoning: false,
  contextWindow: 64000,
  maxTokens: 4096,
};

const DEFAULT_USAGE = {
  input: 120,
  output: 4,
  cacheRead: 1000,
  cacheWrite: 0,
  totalTokens: 1124,
  cost: { input: 0.000036, output: 0.000004, cacheRead: 0.000006, cacheWrite: 0, total: 0.000046 },
};

const SYSTEM_TOOLS = [
  { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
  { name: "bash", description: "Run a command", parameters: { type: "object", properties: { command: { type: "string" } } } },
];

function makeCleanRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xh-suggest-batch7-"));
}

function removeRoot(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
}

let mtimeTick = 0;
function writeUserValues(root: string, values: Record<string, unknown>, updatedAt = 111): string {
  const paths = xhSuggestConfigPaths(root);
  fs.mkdirSync(path.dirname(paths.valuesPath), { recursive: true });
  fs.writeFileSync(paths.valuesPath, JSON.stringify({ values, updatedAt }), "utf8");
  mtimeTick += 1;
  const when = new Date(Date.now() + mtimeTick * 5000);
  fs.utimesSync(paths.valuesPath, when, when);
  return paths.valuesPath;
}

function writeLegacy(root: string, value: unknown): string {
  const file = path.join(root, "xh-suggest.json");
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value), "utf8");
  return file;
}

function readSchema(root: string): any {
  return JSON.parse(fs.readFileSync(xhSuggestConfigPaths(root).schemaPath, "utf8"));
}

function predictionPath(root: string, sessionId = "session-1"): string {
  return path.join(root, "xh-suggest", "next", sessionId + ".json");
}

function createFakePi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const busHandlers = new Map<string, Array<(payload: any) => any>>();
  const commands = new Map<string, any>();
  const usage: any[] = [];
  const entries: Array<{ customType: string; data: any }> = [];
  const pi: any = {
    on(event: string, handler: (event: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        handlers.set(event, (handlers.get(event) ?? []).filter((item) => item !== handler));
      };
    },
    events: {
      on(channel: string, handler: (payload: any) => any) {
        const list = busHandlers.get(channel) ?? [];
        list.push(handler);
        busHandlers.set(channel, list);
        return () => {
          busHandlers.set(channel, (busHandlers.get(channel) ?? []).filter((item) => item !== handler));
        };
      },
      emit(channel: string, payload: any) {
        for (const handler of [...(busHandlers.get(channel) ?? [])]) handler(payload);
      },
    },
    registerCommand(name: string, options: any) {
      commands.set(name, options);
    },
    appendEntry(customType: string, data: any) {
      entries.push({ customType, data });
    },
    appendUsage(record: any) {
      usage.push(record);
    },
  };
  async function emit(event: string, payload: any, ctx: any) {
    for (const handler of [...(handlers.get(event) ?? [])]) {
      await handler(payload, ctx);
    }
  }
  return { pi, emit, commands, usage, entries };
}

function textStream(text: string, options: { usage?: any; provider?: string; model?: string } = {}) {
  const usage = options.usage ?? DEFAULT_USAGE;
  return (async function* () {
    if (text) yield { type: "text_delta", delta: text };
    yield {
      type: "done",
      reason: "stop",
      message: {
        role: "assistant",
        content: text ? [{ type: "text", text }] : [],
        api: "openai-completions",
        provider: options.provider ?? "deepseek",
        model: options.model ?? "deepseek-flash",
        usage,
        stopReason: "stop",
        timestamp: 3000,
      },
    };
  })();
}

function createCtx(
  branch: any[],
  options: {
    sessionId?: string;
    systemPrompt?: string;
    streamFactory?: (model: any, context: any, options: any, callIndex: number) => any;
    model?: any;
    available?: any[];
    findImpl?: (provider: string, modelId: string) => any;
    includeFind?: boolean;
  } = {},
) {
  const calls: Array<{ model: any; context: any; options: any }> = [];
  const finds: Array<[string, string]> = [];
  const ui = {
    notifications: [] as Array<{ message: string; level?: string }>,
    statuses: {} as Record<string, string>,
    notify(message: string, level?: string) {
      ui.notifications.push({ message, level });
    },
    setStatus(key: string, value: string) {
      ui.statuses[key] = value;
    },
  };
  const sessionId = options.sessionId ?? "session-1";
  const model = options.model === undefined ? TEST_MODEL : options.model;
  const registry: any = {
    streamSimple(usedModel: any, context: any, requestOptions: any) {
      calls.push({ model: usedModel, context, options: requestOptions });
      const factory = options.streamFactory ?? (() => textStream("提交"));
      return factory(usedModel, context, requestOptions, calls.length);
    },
  };
  if (options.includeFind !== false) {
    registry.find = (provider: string, modelId: string) => {
      finds.push([provider, modelId]);
      if (options.findImpl) return options.findImpl(provider, modelId);
      return provider === OTHER_MODEL.provider && modelId === OTHER_MODEL.id ? OTHER_MODEL : undefined;
    };
  }
  if (options.available !== undefined) {
    registry.getAvailable = () => options.available;
  }
  const ctx: any = {
    cwd: "X:\\proj",
    sessionManager: {
      getBranch: () => branch,
      getSessionId: () => sessionId,
    },
    model,
    modelRegistry: registry,
    ui,
    isIdle: () => true,
    getSystemPrompt: () => options.systemPrompt ?? "MAIN SYSTEM PROMPT",
  };
  return { ctx, calls, ui, finds };
}

function userEntry(id: string, text: string, timestamp = 1000) {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    message: { role: "user", content: [{ type: "text", text }], timestamp },
  };
}

function assistantEntry(id: string, options: { stopReason?: string; text?: string; timestamp?: number } = {}) {
  const timestamp = options.timestamp ?? 2000;
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text: options.text ?? "修好了" }],
      api: "openai-completions",
      provider: "deepseek",
      model: "deepseek-flash",
      usage: DEFAULT_USAGE,
      stopReason: options.stopReason ?? "stop",
      timestamp,
    },
  };
}

function toolResultEntry(id: string, toolName: string, text: string, timestamp = 1500) {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    message: {
      role: "toolResult",
      toolCallId: "call-" + id,
      toolName,
      content: [{ type: "text", text }],
      isError: false,
      timestamp,
    },
  };
}

function normalBranch() {
  return [userEntry("u1", "把测试修好"), assistantEntry("a1")];
}

const mainTranscript = () => [
  {
    role: "system",
    content: "MAIN SYSTEM PROMPT",
    sections: { tools: "TOOL SECTION" },
    toolsAdded: SYSTEM_TOOLS,
    timestamp: 0,
  },
  { role: "user", content: [{ type: "text", text: "把测试修好" }], timestamp: 1000 },
  {
    role: "assistant",
    content: [{ type: "text", text: "修好了" }],
    api: "openai-completions",
    provider: "deepseek",
    model: "deepseek-flash",
    usage: DEFAULT_USAGE,
    stopReason: "stop",
    timestamp: 2000,
  },
];

async function flush(rounds = 12) {
  for (let index = 0; index < rounds; index++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function waitFor(predicate: () => boolean, attempts = 300) {
  for (let index = 0; index < attempts; index++) {
    if (predicate()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return predicate();
}

async function emitCaptured(fake: ReturnType<typeof createFakePi>, ctx: any) {
  // Pi's order: the request is captured before the reply exists, then the reply ends.
  const messages: any[] = mainTranscript();
  const reply = messages.pop();
  await fake.emit("context_with_system", { type: "context_with_system", messages }, ctx);
  await fake.emit("message_end", { type: "message_end", message: reply }, ctx);
}

async function settle(fake: ReturnType<typeof createFakePi>, ctx: any, event: any = { type: "agent_settled", aborted: false }) {
  await fake.emit("agent_settled", event, ctx);
}

function createFakeTimers() {
  const timers = new Map<number, { fn: () => void; ms: number; cleared: boolean }>();
  const scheduled: Array<{ ms: number; cleared: boolean; fired: boolean }> = [];
  let nextId = 1;
  return {
    timers,
    scheduled,
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      const entry = { fn, ms, cleared: false };
      timers.set(id, entry);
      const record = { ms, cleared: false, fired: false };
      scheduled.push(record);
      return { id, record, unref() { return this; } };
    },
    clearTimeout(handle: any) {
      if (!handle) return;
      const entry = timers.get(handle.id);
      if (entry) {
        entry.cleared = true;
        timers.delete(handle.id);
      }
      if (handle.record) handle.record.cleared = true;
    },
    fire(ms: number) {
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.ms === ms) {
          timers.delete(id);
          const record = scheduled.find((item) => item.ms === ms && !item.cleared && !item.fired);
          if (record) record.fired = true;
          entry.fn();
          return true;
        }
      }
      return false;
    },
    pendingMs() {
      return [...timers.values()].map((entry) => entry.ms);
    },
  };
}

// ---------------------------------------------------------------------------
// Config resolution and fallback
// ---------------------------------------------------------------------------

test("配置读取：默认值、无效项按类型/范围忽略并写日志、文件值 > 环境变量 > 默认值、损坏文件不报错", () => {
  const root = makeCleanRoot();
  try {
    const logs: string[] = [];
    const clean = resolveXhSuggestConfig({ piAgentRoot: root, env: {}, log: (m) => logs.push(m) });
    assert.deepEqual(clean.values, XH_SUGGEST_DEFAULTS);
    assert.deepEqual(clean.values, { enabled: true, model: "", maxChars: 50, delaySeconds: 2, timeoutSeconds: 8 });
    for (const key of ["enabled", "model", "maxChars", "delaySeconds", "timeoutSeconds"]) {
      assert.deepEqual(clean.effective[key as keyof typeof clean.effective], { value: (XH_SUGGEST_DEFAULTS as any)[key], source: "default" });
    }
    assert.equal(clean.mtimeMs, null);
    assert.equal(logs.length, 0);

    // Invalid types / out-of-range values are ignored item by item, with a log line naming the key.
    writeUserValues(root, { enabled: "yes", model: 42, maxChars: 999, delaySeconds: -1, timeoutSeconds: "8" });
    const invalidLogs: string[] = [];
    const invalid = resolveXhSuggestConfig({ piAgentRoot: root, env: {}, log: (m) => invalidLogs.push(m) });
    assert.deepEqual(invalid.values, XH_SUGGEST_DEFAULTS);
    for (const key of ["enabled", "model", "maxChars", "delaySeconds", "timeoutSeconds"]) {
      assert.equal(invalid.effective[key as keyof typeof invalid.effective].source, "default", key);
      assert.ok(invalidLogs.some((line) => line.includes(key)), "log should mention " + key);
    }

    // File > env > default.
    writeUserValues(root, { enabled: false, model: "deepseek/deepseek-flash", maxChars: 80 });
    const mixed = resolveXhSuggestConfig({
      piAgentRoot: root,
      env: { XH_SUGGEST_MAX_CHARS: "70", XH_SUGGEST_TIMEOUT_SECONDS: "20", XH_SUGGEST_DELAY_SECONDS: "not-a-number" },
      log: (m) => logs.push(m),
    });
    assert.equal(mixed.values.enabled, false);
    assert.equal(mixed.effective.enabled.source, "file");
    assert.equal(mixed.values.model, "deepseek/deepseek-flash");
    assert.equal(mixed.effective.model.source, "file");
    assert.equal(mixed.values.maxChars, 80);
    assert.equal(mixed.effective.maxChars.source, "file");
    assert.equal(mixed.values.timeoutSeconds, 20);
    assert.equal(mixed.effective.timeoutSeconds.source, "env");
    assert.equal(mixed.values.delaySeconds, 2);
    assert.equal(mixed.effective.delaySeconds.source, "default");
    assert.ok(logs.some((line) => line.includes("XH_SUGGEST_DELAY_SECONDS")));

    // Remove maxChars from the file: env value wins next.
    writeUserValues(root, { enabled: false, model: "deepseek/deepseek-flash" });
    const envWins = resolveXhSuggestConfig({
      piAgentRoot: root,
      env: { XH_SUGGEST_MAX_CHARS: "70" },
    });
    assert.equal(envWins.values.maxChars, 70);
    assert.equal(envWins.effective.maxChars.source, "env");

    // Invalid model format falls back; non-empty provider/id format is accepted even if not listed as available.
    writeUserValues(root, { model: "no-slash-here" });
    const badModelLogs: string[] = [];
    const badModel = resolveXhSuggestConfig({ piAgentRoot: root, env: {}, log: (m) => badModelLogs.push(m) });
    assert.equal(badModel.values.model, "");
    assert.equal(badModel.effective.model.source, "default");
    assert.ok(badModelLogs.some((line) => line.includes("model")));
    writeUserValues(root, { model: "remote/unlisted-model" });
    assert.equal(resolveXhSuggestConfig({ piAgentRoot: root, env: {} }).values.model, "remote/unlisted-model");

    // Corrupt user values file: no throw, fall back to env/default.
    fs.writeFileSync(xhSuggestConfigPaths(root).valuesPath, "{not json", "utf8");
    const corruptLogs: string[] = [];
    const corrupt = resolveXhSuggestConfig({
      piAgentRoot: root,
      env: { XH_SUGGEST_MAX_CHARS: "66" },
      log: (m) => corruptLogs.push(m),
    });
    assert.equal(corrupt.values.maxChars, 66);
    assert.equal(corrupt.effective.maxChars.source, "env");
    assert.equal(corrupt.values.enabled, true);
    assert.equal(corrupt.values.delaySeconds, 2);
    assert.ok(corruptLogs.length > 0);
  } finally {
    removeRoot(root);
  }
});

test("旧文件兼容：新用户值文件有 enabled 以新文件为准，没有就读旧 xh-suggest.json", () => {
  const root = makeCleanRoot();
  try {
    writeLegacy(root, { enabled: false });
    let config = resolveXhSuggestConfig({ piAgentRoot: root, env: {} });
    assert.equal(config.values.enabled, false);
    assert.equal(config.effective.enabled.source, "file");

    writeUserValues(root, { enabled: true });
    config = resolveXhSuggestConfig({ piAgentRoot: root, env: {} });
    assert.equal(config.values.enabled, true);
    assert.equal(config.effective.enabled.source, "file");

    writeUserValues(root, { maxChars: 60 });
    config = resolveXhSuggestConfig({ piAgentRoot: root, env: {} });
    assert.equal(config.values.enabled, false);
    assert.equal(config.values.maxChars, 60);
    assert.equal(config.effective.enabled.source, "file");

    fs.writeFileSync(xhSuggestConfigPaths(root).valuesPath, "{broken", "utf8");
    config = resolveXhSuggestConfig({ piAgentRoot: root, env: {} });
    assert.equal(config.values.enabled, false, "corrupt new file falls back to legacy enabled");

    writeLegacy(root, { enabled: "not-bool" });
    fs.writeFileSync(xhSuggestConfigPaths(root).valuesPath, JSON.stringify({ values: {}, updatedAt: 1 }), "utf8");
    const logs: string[] = [];
    config = resolveXhSuggestConfig({ piAgentRoot: root, env: {}, log: (m) => logs.push(m) });
    assert.equal(config.values.enabled, true);
    assert.equal(config.effective.enabled.source, "default");
    assert.ok(logs.some((line) => line.includes("旧配置文件")));
  } finally {
    removeRoot(root);
  }
});

test("说明文件：加载即写；session_start 按 getAvailable 重写 model 选项；取不到注册表只留跟随当前会话", async () => {
  const root = makeCleanRoot();
  try {
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => 12345, env: {} });
    const initial = readSchema(root);
    assert.equal(initial.extension, "xh-suggest");
    assert.equal(typeof initial.title, "string");
    assert.ok(initial.title.length > 0);
    assert.equal(typeof initial.description, "string");
    assert.ok(initial.description.length > 0);
    assert.equal(initial.version, 1);
    assert.equal(initial.writtenAt, 12345);
    assert.deepEqual(initial.items.map((item: any) => item.key), ["enabled", "model", "maxChars", "delaySeconds", "timeoutSeconds"]);
    for (const item of initial.items) {
      assert.ok(typeof item.label === "string" && item.label.length > 0, item.key + " label");
      assert.ok(typeof item.help === "string" && item.help.length > 0, item.key + " help");
      assert.equal(item.applies, "next_turn");
    }
    const byKey: Record<string, any> = Object.fromEntries(initial.items.map((item: any) => [item.key, item]));
    assert.equal(byKey.enabled.type, "boolean");
    assert.equal(byKey.enabled.default, true);
    assert.equal(byKey.maxChars.type, "number");
    assert.equal(byKey.maxChars.default, 50);
    assert.equal(byKey.maxChars.min, 10);
    assert.equal(byKey.maxChars.max, 120);
    assert.equal(byKey.delaySeconds.default, 2);
    assert.equal(byKey.delaySeconds.min, 0);
    assert.equal(byKey.delaySeconds.max, 10);
    assert.equal(byKey.timeoutSeconds.default, 8);
    assert.equal(byKey.timeoutSeconds.min, 3);
    assert.equal(byKey.timeoutSeconds.max, 30);
    assert.equal(byKey.model.type, "model");
    assert.equal(byKey.model.default, "");
    assert.deepEqual(byKey.model.options, [{ value: "", label: "跟随当前会话" }]);
    for (const key of ["enabled", "model", "maxChars", "delaySeconds", "timeoutSeconds"]) {
      assert.deepEqual(initial.effective[key], { value: (XH_SUGGEST_DEFAULTS as any)[key], source: "default" });
    }

    // session_start with modelRegistry.getAvailable -> dynamic model options after the fixed first item.
    const available = [
      { provider: "deepseek", id: "deepseek-flash", name: "DeepSeek Flash" },
      { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
      { provider: "deepseek", id: "deepseek-flash", name: "Duplicate" },
    ];
    const { ctx } = createCtx(normalBranch(), { available });
    let nowValue = 22222;
    // Re-create with mutable now to check writtenAt changes.
    const fake2 = createFakePi();
    const root2 = makeCleanRoot();
    try {
      createXhSuggest(fake2.pi, { piAgentRoot: root2, now: () => nowValue, env: {} });
      await fake2.emit("session_start", { type: "session_start" }, ctx);
      const schema = readSchema(root2);
      assert.equal(schema.writtenAt, nowValue);
      assert.deepEqual(schema.items.find((item: any) => item.key === "model").options, [
        { value: "", label: "跟随当前会话" },
        { value: "deepseek/deepseek-flash", label: "DeepSeek Flash（deepseek/deepseek-flash）" },
        { value: "anthropic/claude-sonnet", label: "Claude Sonnet（anthropic/claude-sonnet）" },
      ]);
      nowValue = 33333;
      const { ctx: noRegistryCtx } = createCtx(normalBranch());
      delete (noRegistryCtx as any).modelRegistry;
      await fake2.emit("session_start", { type: "session_start" }, noRegistryCtx);
      const fallbackSchema = readSchema(root2);
      assert.equal(fallbackSchema.writtenAt, 33333);
      assert.deepEqual(fallbackSchema.items.find((item: any) => item.key === "model").options, [{ value: "", label: "跟随当前会话" }]);
    } finally {
      removeRoot(root2);
    }

    // Pure helpers: getAvailable missing / throwing / malformed models -> only fixed first option.
    assert.deepEqual(modelOptionsFromRegistry(undefined), [FOLLOW_SESSION_OPTION]);
    assert.deepEqual(modelOptionsFromRegistry({ getAvailable() { throw new Error("boom"); } }), [FOLLOW_SESSION_OPTION]);
    assert.deepEqual(modelOptionsFromRegistry({ getAvailable: () => "nope" }), [FOLLOW_SESSION_OPTION]);
    const built = buildSettingsSchema(suggestSettings(modelOptionsFromRegistry(null)), resolveXhSuggestConfig({ piAgentRoot: root, env: {} }), 777);
    assert.equal(built.items.find((item) => item.key === "model")?.options?.[0].value, "");
    assert.equal(built.items.find((item) => item.key === "model")?.options?.length, 1);
  } finally {
    removeRoot(root);
  }
});

test("/suggest on/off 原子写新的用户值文件并保留其他值；status 显示各项实际值与来源", async () => {
  const root = makeCleanRoot();
  try {
    writeUserValues(root, { maxChars: 77, model: "deepseek/deepseek-flash" });
    const fake = createFakePi();
    createXhSuggest(fake.pi, {
      piAgentRoot: root,
      now: () => 5000,
      env: { XH_SUGGEST_TIMEOUT_SECONDS: "15" },
      debugLog: () => {},
    });
    const { ctx, calls, ui } = createCtx(normalBranch(), { available: [{ provider: "deepseek", id: "deepseek-flash", name: "DeepSeek Flash" }] });
    const command = fake.commands.get("suggest");
    assert.ok(command);

    await command.handler("status", ctx);
    const status = ui.statuses.xh_suggest;
    assert.match(status, /开启/);
    assert.match(status, /maxChars|预测最长字数/);
    assert.ok(status.includes("预测最长字数=77（用户设置）"), status);
    assert.ok(status.includes("一轮结束后预测下一句=开启（默认）"), status);
    assert.ok(status.includes("预测用的模型=deepseek/deepseek-flash（用户设置）"), status);
    assert.ok(status.includes("预测请求超时（秒）=15（环境变量）"), status);
    assert.ok(status.includes("=2（默认）"), status);
    assert.equal(ui.notifications.length, 0);

    const paths = xhSuggestConfigPaths(root);
    assert.equal(fs.existsSync(path.join(root, "xh-suggest.json")), false);
    await command.handler("off", ctx);
    const afterOff = JSON.parse(fs.readFileSync(paths.valuesPath, "utf8"));
    assert.deepEqual(afterOff, { values: { maxChars: 77, model: "deepseek/deepseek-flash", enabled: false }, updatedAt: 5000 });
    assert.deepEqual(fs.readdirSync(path.dirname(paths.valuesPath)).filter((name) => name.endsWith(".tmp")), []);
    assert.match(ui.statuses.xh_suggest, /关闭/);
    const schemaOff = readSchema(root);
    assert.deepEqual(schemaOff.effective.enabled, { value: false, source: "file" });

    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    await flush();
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(predictionPath(root)), false);

    await command.handler("on", ctx);
    const afterOn = JSON.parse(fs.readFileSync(paths.valuesPath, "utf8"));
    assert.equal(afterOn.values.enabled, true);
    assert.equal(afterOn.values.maxChars, 77);
    assert.equal(afterOn.values.model, "deepseek/deepseek-flash");
    assert.equal(afterOn.updatedAt, 5000);
    assert.match(ui.statuses.xh_suggest, /开启/);
  } finally {
    removeRoot(root);
  }
});

test("每轮开始与结束按 mtime 重读：没变不重写，变了下一轮生效", async () => {
  const root = makeCleanRoot();
  try {
    let nowValue = 1000;
    const logs: string[] = [];
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => nowValue, env: {}, debugLog: (m) => logs.push(m) });
    assert.equal(readSchema(root).writtenAt, 1000);
    const { ctx, calls } = createCtx(normalBranch());

    // Missing file both times: mtime unchanged (null) -> no re-read, no schema rewrite.
    nowValue = 1001;
    await fake.emit("before_agent_start", { type: "before_agent_start", systemPrompt: "S", messageType: "user" }, ctx);
    assert.equal(readSchema(root).writtenAt, 1000);

    // File created with a new mtime -> re-read at turn start, schema rewritten with the new effective value.
    writeUserValues(root, { enabled: false });
    nowValue = 1002;
    await fake.emit("before_agent_start", { type: "before_agent_start", systemPrompt: "S", messageType: "user" }, ctx);
    let schema = readSchema(root);
    assert.equal(schema.writtenAt, 1002);
    assert.deepEqual(schema.effective.enabled, { value: false, source: "file" });
    assert.match(ctx.ui.statuses.xh_suggest, /关闭/);

    // Unchanged mtime: no rewrite even though now() advanced.
    nowValue = 1003;
    await fake.emit("before_agent_start", { type: "before_agent_start", systemPrompt: "S", messageType: "user" }, ctx);
    assert.equal(readSchema(root).writtenAt, 1002);

    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    await flush();
    assert.equal(calls.length, 0, "disabled by the reloaded config");

    // Turn-end check: file changes to enabled + delaySeconds 0 right before settle; settle re-reads and generates.
    writeUserValues(root, { enabled: true, delaySeconds: 0, maxChars: 33 });
    nowValue = 1004;
    await settle(fake, ctx);
    assert.equal(await waitFor(() => calls.length === 1 && fs.existsSync(predictionPath(root))), true);
    schema = readSchema(root);
    assert.equal(schema.writtenAt, 1004);
    assert.deepEqual(schema.effective.enabled, { value: true, source: "file" });
    assert.deepEqual(schema.effective.maxChars, { value: 33, source: "file" });
    assert.deepEqual(schema.effective.delaySeconds, { value: 0, source: "file" });
    assert.equal(fs.existsSync(predictionPath(root)), true);
  } finally {
    removeRoot(root);
  }
});

// ---------------------------------------------------------------------------
// delaySeconds wait / cancel
// ---------------------------------------------------------------------------

test("delaySeconds：通过前置判断后先等配置的秒数再发请求，随后按 timeoutSeconds 计时", async () => {
  const root = makeCleanRoot();
  try {
    writeUserValues(root, { delaySeconds: 5, timeoutSeconds: 9 });
    const timers = createFakeTimers();
    const fake = createFakePi();
    createXhSuggest(fake.pi, {
      piAgentRoot: root,
      now: () => 500,
      env: {},
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
      debugLog: () => {},
    });
    const { ctx, calls } = createCtx(normalBranch(), { streamFactory: () => textStream("提交") });
    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    await flush();
    assert.equal(calls.length, 0, "no request during the delay window");
    assert.deepEqual(timers.pendingMs(), [5000]);
    assert.equal(timers.scheduled[0].ms, 5000);

    assert.equal(timers.fire(5000), true);
    assert.equal(await waitFor(() => calls.length === 1 && fs.existsSync(predictionPath(root))), true);
    assert.equal(timers.scheduled[1].ms, 9000);
    assert.equal(timers.scheduled[1].cleared, true, "request timer cleared after completion");
    assert.equal(fs.existsSync(predictionPath(root)), true);
    assert.equal(JSON.parse(fs.readFileSync(predictionPath(root), "utf8")).text, "提交");
  } finally {
    removeRoot(root);
  }
});

test("delaySeconds：等待期间用户发消息或新一轮开始会取消，不发请求也不留文件", async () => {
  for (const eventName of ["input", "before_agent_start"]) {
    const root = makeCleanRoot();
    try {
      writeUserValues(root, { delaySeconds: 4 });
      const timers = createFakeTimers();
      const logs: string[] = [];
      const fake = createFakePi();
      createXhSuggest(fake.pi, {
        piAgentRoot: root,
        now: () => 700,
        env: {},
        setTimeout: timers.setTimeout,
        clearTimeout: timers.clearTimeout,
        debugLog: (m) => logs.push(m),
      });
      const { ctx, calls, ui } = createCtx(normalBranch());
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      await flush();
      assert.equal(calls.length, 0, eventName);
      assert.deepEqual(timers.pendingMs(), [4000], eventName);

      await fake.emit(
        eventName,
        eventName === "before_agent_start"
          ? { type: "before_agent_start", systemPrompt: "S", messageType: "user" }
          : { type: "input", text: "新消息", source: "interactive" },
        ctx,
      );
      await flush();
      assert.equal(calls.length, 0, eventName + " must cancel before the request starts");
      assert.deepEqual(timers.pendingMs(), [], eventName + " delay timer cleared");
      assert.equal(fs.existsSync(predictionPath(root)), false, eventName);

      // A timer firing after cancellation must not start anything either (it was removed from the table).
      assert.equal(timers.fire(4000), false, eventName);
      await flush();
      assert.equal(calls.length, 0, eventName);
      assert.equal(ui.notifications.length, 0, eventName);
      assert.equal(fake.usage.length, 0, eventName);
      assert.ok(logs.some((line) => line.includes("invalidated")), eventName + " logs invalidation");
    } finally {
      removeRoot(root);
    }
  }
});

// ---------------------------------------------------------------------------
// Specified model
// ---------------------------------------------------------------------------

test("指定模型：find(provider, modelId)，只带最近 6 轮（工具结果截 200 字），用自己的短提示、不带工具、不复用主会话前缀", async () => {
  const root = makeCleanRoot();
  try {
    writeUserValues(root, { model: "other/model-x", delaySeconds: 0, timeoutSeconds: 10 });
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => 9000, env: {}, debugLog: () => {} });

    const branch: any[] = [];
    for (let i = 1; i <= 8; i++) {
      branch.push(userEntry("u" + i, "问题" + i, 1000 + i));
      if (i === 8) {
        branch.push(toolResultEntry("t1", "read", "x".repeat(500), 1500 + i));
      }
      branch.push(assistantEntry("a" + i, { text: "回答" + i, timestamp: 2000 + i }));
    }
    const { ctx, calls, finds, ui } = createCtx(branch, {
      available: [TEST_MODEL, OTHER_MODEL],
      streamFactory: () => textStream("按建议改", { provider: "other", model: "model-x" }),
    });
    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => calls.length === 1 && fs.existsSync(predictionPath(root))), true);

    assert.deepEqual(finds, [["other", "model-x"]]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, OTHER_MODEL);
    const context = calls[0].context;
    assert.equal(context.systemPrompt, XH_SUGGEST_SHORT_SYSTEM_PROMPT);
    assert.notEqual(context.systemPrompt, "MAIN SYSTEM PROMPT\n\nTOOL SECTION");
    assert.equal(context.systemPrompt.includes("MAIN SYSTEM PROMPT"), false);
    assert.equal(context.tools, undefined, "specified model does not receive the main session tools");
    assert.equal(calls[0].options.sessionId, undefined, "no main-session prefix/session reuse");
    assert.equal(calls[0].options.cacheRetention, "none");
    assert.equal(calls[0].options.maxTokens, 60);
    assert.equal(calls[0].options.reasoning, "off");
    assert.equal(calls[0].options.disableContinuation, true);
    assert.ok(calls[0].options.signal instanceof AbortSignal);

    const messages = context.messages;
    const instruction = messages[messages.length - 1];
    assert.equal(instruction.role, "user");
    assert.equal(instruction.content, NEXT_PROMPT_INSTRUCTION);
    const history = messages.slice(0, -1);
    // 6 turns (3..8) * (user + assistant) = 12, plus the tool result rendered as a short text message.
    assert.equal(RECENT_HISTORY_TURNS, 6);
    assert.equal(TOOL_RESULT_MAX_CHARS, 200);
    assert.equal(history.length, 13);
    const serialized = JSON.stringify(history);
    for (const i of [3, 4, 5, 6, 7, 8]) {
      assert.ok(serialized.includes("问题" + i), "expected recent turn " + i);
      assert.ok(serialized.includes("回答" + i), "expected recent turn " + i);
    }
    for (const i of [1, 2]) {
      assert.equal(serialized.includes("问题" + i), false, "old turn " + i + " must be dropped");
      assert.equal(serialized.includes("回答" + i), false, "old turn " + i + " must be dropped");
    }
    assert.equal(serialized.includes("把测试修好"), false, "must not reuse the captured main prefix");
    assert.equal(serialized.includes("MAIN SYSTEM PROMPT"), false);
    const toolMessage = history.find((message: any) => message.content?.[0]?.text === "x".repeat(200));
    assert.ok(toolMessage, "tool result included");
    assert.equal(toolMessage.role, "user");
    assert.equal(toolMessage.content[0].text, "x".repeat(200));
    assert.equal(toolMessage.content[0].text.length, 200);
    assert.equal(JSON.stringify(history).includes("x".repeat(201)), false);
    for (const message of history) {
      assert.ok(message.role === "user" || message.role === "assistant");
    }

    assert.equal(fake.usage.length, 1);
    assert.equal(fake.usage[0].kind, "xh-suggest");
    assert.equal(fake.usage[0].provider, "other");
    assert.equal(fake.usage[0].model, "model-x");
    assert.equal(JSON.parse(fs.readFileSync(predictionPath(root), "utf8")).text, "按建议改");
    assert.equal(ui.notifications.length, 0);
  } finally {
    removeRoot(root);
  }
});

test("指定模型：取不到、未登录/抛错或请求出错时安静跳过并写日志，不退回主模型", async () => {
  const scenarios: Array<{ name: string; options: any; expectCalls: number; model?: string }> = [
    { name: "find returns undefined", options: { findImpl: () => undefined }, expectCalls: 0 },
    { name: "find throws not logged in", options: { findImpl: () => { throw new Error("not logged in"); } }, expectCalls: 0 },
    { name: "registry has no find", options: { includeFind: false }, expectCalls: 0 },
    {
      name: "provider request error",
      model: "other/model-x",
      options: {
        streamFactory: () => (async function* () {
          yield { type: "error", reason: "error", error: { errorMessage: "other provider boom" } };
        })(),
      },
      expectCalls: 1,
    },
  ];
  for (const scenario of scenarios) {
    const root = makeCleanRoot();
    try {
      writeUserValues(root, { model: scenario.model ?? "missing/model", delaySeconds: 0 });
      const logs: string[] = [];
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root, now: () => 8000, env: {}, debugLog: (m) => logs.push(m) });
      const { ctx, calls, finds, ui } = createCtx(normalBranch(), scenario.options);
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      await flush();
      assert.equal(calls.length, scenario.expectCalls, scenario.name);
      for (const call of calls) {
        assert.equal(call.model === TEST_MODEL, false, scenario.name + " must not fall back to the main model");
        assert.equal(call.model === OTHER_MODEL, true, scenario.name);
      }
      assert.equal(fake.usage.length, 0, scenario.name);
      assert.equal(fs.existsSync(predictionPath(root)), false, scenario.name);
      assert.equal(ui.notifications.length, 0, scenario.name + " stays quiet (no notify)");
      assert.ok(logs.length >= 1, scenario.name + " writes a log line");
      if (scenario.expectCalls === 0 && scenario.options.includeFind !== false) {
        assert.deepEqual(finds, [["missing", "model"]], scenario.name);
      }
      if (scenario.name === "provider request error") {
        assert.ok(logs.some((line) => line.includes("failed")));
      } else {
        assert.ok(logs.some((line) => line.includes("skip")), scenario.name + " logs skip");
      }
    } finally {
      removeRoot(root);
    }
  }
});

// ---------------------------------------------------------------------------
// maxChars
// ---------------------------------------------------------------------------

test("maxChars：过滤按配置值生效，跟随当前会话与指定模型两种模式都过滤长度和语气", async () => {
  // Pure filter extension.
  assert.equal(filterSuggestion("字".repeat(12), null, 12), "字".repeat(12));
  assert.equal(filterSuggestion("字".repeat(13), null, 12), null);
  assert.equal(filterSuggestion("字".repeat(13), null), "字".repeat(13), "default stays 50");
  assert.equal(filterSuggestion("字".repeat(50), null), "字".repeat(50));
  assert.equal(filterSuggestion("字".repeat(51), null), null);

  const scenarios: Array<{ name: string; model?: string; text: string; expectSaved: boolean; maxChars: number }> = [
    { name: "follow too long", text: "字".repeat(13), expectSaved: false, maxChars: 12 },
    { name: "follow exact", text: "字".repeat(12), expectSaved: true, maxChars: 12 },
    { name: "follow assistant tone", text: "好的，我来处理", expectSaved: false, maxChars: 50 },
    { name: "specified too long", model: "other/model-x", text: "字".repeat(13), expectSaved: false, maxChars: 12 },
    { name: "specified exact", model: "other/model-x", text: "字".repeat(12), expectSaved: true, maxChars: 12 },
    { name: "specified assistant tone", model: "other/model-x", text: "好的，我来处理", expectSaved: false, maxChars: 50 },
  ];
  for (const scenario of scenarios) {
    const root = makeCleanRoot();
    try {
      const values: Record<string, unknown> = { delaySeconds: 0, maxChars: scenario.maxChars };
      if (scenario.model) values.model = scenario.model;
      writeUserValues(root, values);
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root, now: () => 4000, env: {}, debugLog: () => {} });
      const { ctx, calls, ui } = createCtx(normalBranch(), {
        streamFactory: () =>
          textStream(scenario.text, scenario.model ? { provider: "other", model: "model-x" } : {}),
      });
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      assert.equal(await waitFor(() => (scenario.expectSaved ? fs.existsSync(predictionPath(root)) : calls.length === 1 && logsDone())), true, scenario.name);
      await flush();
      assert.equal(calls.length, 1, scenario.name);
      if (scenario.expectSaved) {
        assert.equal(JSON.parse(fs.readFileSync(predictionPath(root), "utf8")).text, scenario.text, scenario.name);
      } else {
        assert.equal(fs.existsSync(predictionPath(root)), false, scenario.name);
      }
      assert.equal(ui.notifications.length, 0, scenario.name);
    } finally {
      removeRoot(root);
    }
  }
  function logsDone() {
    return true;
  }
});
