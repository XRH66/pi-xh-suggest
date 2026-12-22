// starter-slice1/extensions/xh-suggest/index.test.ts
// Unit tests for xh-suggest; run with: node --test starter-slice1/extensions/xh-suggest/index.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createXhSuggest,
  filterSuggestion,
  isValidSessionId,
  readEnabledConfig,
  analyzeBackgroundWork,
  NEXT_PROMPT_INSTRUCTION,
  SUGGESTION_TIMEOUT_MS,
  STALE_PREDICTION_MS,
  MAX_SUGGESTION_CHARS,
} from "./index.ts";
import { hasPendingAskUser, isGateRejecting } from "./sessionHold.ts";

// ---------------------------------------------------------------------------
// Fakes and helpers (fake pi / ctx / streamSimple; config & predictions always
// live under a temp piAgentRoot, never the real ~/.pi).
// ---------------------------------------------------------------------------

const TEST_MODEL = {
  id: "deepseek-flash",
  provider: "deepseek",
  name: "DeepSeek Flash",
  api: "openai-completions",
  reasoning: true,
  contextWindow: 128000,
  maxTokens: 8192,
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

function makeRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xh-suggest-test-"));
  // Batch 7: the default delaySeconds is 2s. Existing immediate-generation tests pin it to 0 via the
  // public user values file; config/default/delay behaviour is covered in xhConfig.batch7.test.ts.
  const dir = path.join(root, "xh-config");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "xh-suggest.json"), JSON.stringify({ values: { delaySeconds: 0 }, updatedAt: 0 }), "utf8");
  return root;
}

function removeRoot(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
}

function nextDir(root: string): string {
  return path.join(root, "xh-suggest", "next");
}

function predictionPath(root: string, sessionId = "session-1"): string {
  return path.join(nextDir(root), sessionId + ".json");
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

function createGatedStream(text: string) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const factory = () =>
    (async function* () {
      yield { type: "text_delta", delta: text };
      await gate;
      yield {
        type: "done",
        reason: "stop",
        message: {
          role: "assistant",
          content: [{ type: "text", text }],
          api: "openai-completions",
          provider: "deepseek",
          model: "deepseek-flash",
          usage: DEFAULT_USAGE,
          stopReason: "stop",
          timestamp: 3000,
        },
      };
    })();
  return { factory, release };
}

function createCtx(
  branch: any[],
  options: {
    sessionId?: string;
    systemPrompt?: string;
    streamFactory?: (model: any, context: any, options: any, callIndex: number) => any;
    model?: any;
    branchAvailable?: boolean;
  } = {},
) {
  const calls: Array<{ model: any; context: any; options: any }> = [];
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
  const registry = {
    streamSimple(usedModel: any, context: any, requestOptions: any) {
      calls.push({ model: usedModel, context, options: requestOptions });
      const factory = options.streamFactory ?? (() => textStream("提交"));
      return factory(usedModel, context, requestOptions, calls.length);
    },
  };
  const ctx: any = {
    cwd: "X:\\proj",
    sessionManager: {
      getBranch: () => (options.branchAvailable === false ? null : branch),
      getSessionId: () => sessionId,
    },
    model,
    modelRegistry: registry,
    ui,
    isIdle: () => true,
    getSystemPrompt: () => options.systemPrompt ?? "MAIN SYSTEM PROMPT",
  };
  return { ctx, calls, ui };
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

function toolResultEntry(id: string, toolName: string, details: any, options: { isError?: boolean; timestamp?: number } = {}) {
  const timestamp = options.timestamp ?? 1500;
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    message: {
      role: "toolResult",
      toolCallId: "call-" + id,
      toolName,
      content: [{ type: "text", text: "result" }],
      details,
      isError: options.isError ?? false,
      timestamp,
    },
  };
}

function customMessageEntry(id: string, customType: string, details: any, content = "", timestamp = 1600) {
  return {
    type: "custom_message",
    id,
    parentId: null,
    timestamp: new Date(timestamp).toISOString(),
    customType,
    content,
    display: true,
    details,
  };
}

function customEntry(id: string, customType: string, data: any) {
  return { type: "custom", id, parentId: null, timestamp: new Date(1700).toISOString(), customType, data };
}

function normalBranch() {
  return [userEntry("u1", "把测试修好"), assistantEntry("a1")];
}

const mainUserMessage = { role: "user", content: [{ type: "text", text: "把测试修好" }], timestamp: 1000 };
const mainAssistantMessage = {
  role: "assistant",
  content: [{ type: "text", text: "修好了" }],
  api: "openai-completions",
  provider: "deepseek",
  model: "deepseek-flash",
  usage: DEFAULT_USAGE,
  stopReason: "stop",
  timestamp: 2000,
};
const EXPECTED_SYSTEM_PROMPT = "MAIN SYSTEM PROMPT\n\nTOOL SECTION\n\nEXTRA SECTION";

function fullTranscriptMessages() {
  return [
    {
      role: "system",
      content: "MAIN SYSTEM PROMPT",
      sections: { tools: "TOOL SECTION", extra: "EXTRA SECTION" },
      toolsAdded: SYSTEM_TOOLS,
      timestamp: 0,
    },
    mainUserMessage,
    mainAssistantMessage,
  ];
}

async function flush(rounds = 10) {
  for (let index = 0; index < rounds; index++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function waitFor(predicate: () => boolean, attempts = 200) {
  for (let index = 0; index < attempts; index++) {
    if (predicate()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return predicate();
}

async function emitCaptured(fake: ReturnType<typeof createFakePi>, ctx: any) {
  // Pi's order: the request is captured before the reply exists, then the reply ends.
  const messages = fullTranscriptMessages();
  const reply = messages.pop();
  await fake.emit("context_with_system", { type: "context_with_system", messages }, ctx);
  await fake.emit("message_end", { type: "message_end", message: reply }, ctx);
}

async function settle(fake: ReturnType<typeof createFakePi>, ctx: any, event: any = { type: "agent_settled", aborted: false }) {
  await fake.emit("agent_settled", event, ctx);
}

// ---------------------------------------------------------------------------
// 1. Filtering (pure function)
// ---------------------------------------------------------------------------

test("filterSuggestion: drops NONE/empty/multiline/long/same-as-user/assistant-tone and keeps short user voice", () => {
  assert.equal(filterSuggestion("NONE", "上一句"), null);
  assert.equal(filterSuggestion("none", "上一句"), null);
  assert.equal(filterSuggestion("   ", "上一句"), null);
  assert.equal(filterSuggestion("", "上一句"), null);
  assert.equal(filterSuggestion(null, "上一句"), null);
  assert.equal(filterSuggestion("先看日志\n再改", "上一句"), null);
  assert.equal(filterSuggestion("先看日志\r再改", "上一句"), null);
  assert.equal(filterSuggestion("测".repeat(MAX_SUGGESTION_CHARS + 1), "上一句"), null);
  assert.equal(filterSuggestion("测".repeat(MAX_SUGGESTION_CHARS), "上一句"), "测".repeat(MAX_SUGGESTION_CHARS));
  assert.equal(filterSuggestion("继续修", "继续修"), null);
  assert.equal(filterSuggestion("  继续修  ", "继续修"), null);

  for (const bad of [
    "好的，我来处理",
    "我来改一下",
    "当然可以",
    "Sure, I can help",
    "I'll fix it",
    "I’ll check it",
    "Let me update the file",
  ]) {
    assert.equal(filterSuggestion(bad, "上一句"), null, bad);
  }

  assert.equal(filterSuggestion("提交", "把测试修好"), "提交");
  assert.equal(filterSuggestion("按建议改", "把测试修好"), "按建议改");
  assert.equal(filterSuggestion("先查再规划", "把测试修好"), "先查再规划");
  assert.equal(filterSuggestion('"提交"', "把测试修好"), "提交");
});

// ---------------------------------------------------------------------------
// 2. Normal generation, prefix reuse, file content, usage
// ---------------------------------------------------------------------------

test("normal settle writes prediction file, reuses captured prefix, sorts tools and records usage", async () => {
  const root = makeRoot();
  try {
    const fixedNow = 1766000000000;
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => fixedNow });
    const branch = normalBranch();
    const { ctx, calls, ui } = createCtx(branch);

    // context (no system) first, then the full context_with_system snapshot; the latter wins.
    await fake.emit("context", { type: "context", messages: [mainUserMessage] }, ctx);
    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);

    const saved = JSON.parse(fs.readFileSync(predictionPath(root), "utf8"));
    assert.deepEqual(saved, {
      sessionId: "session-1",
      text: "提交",
      forEntryId: "a1",
      lastUserEntryId: "u1",
      createdAt: fixedNow,
    });
    assert.deepEqual(fs.readdirSync(nextDir(root)), ["session-1.json"]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, TEST_MODEL);
    assert.equal(calls[0].context.systemPrompt, EXPECTED_SYSTEM_PROMPT);
    assert.equal(calls[0].context.messages.length, 3);
    assert.deepEqual(calls[0].context.messages.slice(0, 2), [mainUserMessage, mainAssistantMessage]);
    const instruction = calls[0].context.messages[2];
    assert.equal(instruction.role, "user");
    assert.equal(instruction.content, NEXT_PROMPT_INSTRUCTION);
    assert.equal(instruction.timestamp, fixedNow);
    assert.match(instruction.content, /user's perspective/i);
    assert.match(instruction.content, /same language/i);
    assert.match(instruction.content, /one single sentence/i);
    assert.match(instruction.content, /as short as possible/i);
    assert.match(instruction.content, /user's own voice/i);
    assert.match(instruction.content, /never the assistant's voice/i);
    assert.match(instruction.content, /NONE/);
    assert.deepEqual(calls[0].context.tools.map((tool: any) => tool.name), ["bash", "read"]);

    const options = calls[0].options;
    assert.equal(options.maxTokens, 60);
    assert.equal(options.reasoning, "off");
    assert.equal(options.cacheRetention, "none");
    assert.equal(options.disableContinuation, true);
    assert.equal(options.sessionId, "session-1");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);

    assert.equal(fake.usage.length, 1);
    assert.equal(fake.usage[0].kind, "xh-suggest");
    assert.equal(fake.usage[0].provider, "deepseek");
    assert.equal(fake.usage[0].model, "deepseek-flash");
    assert.deepEqual(fake.usage[0].usage, DEFAULT_USAGE);
    assert.equal(typeof fake.usage[0].note, "string");
    assert.equal(fake.entries.length, 0);
    assert.equal(ui.notifications.length, 0);
  } finally {
    removeRoot(root);
  }
});

test("context fallback captures system prompt via ctx.getSystemPrompt and messages without system", async () => {
  const root = makeRoot();
  try {
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => 1234 });
    const branch = normalBranch();
    const { ctx, calls } = createCtx(branch, { streamFactory: () => textStream("按建议改"), systemPrompt: "FROM CTX" });
    const user = { role: "user", content: "hello", timestamp: 1 };
    const assistant = branch[1].message;
    await fake.emit("context", { type: "context", messages: [user] }, ctx);
    await fake.emit("message_end", { type: "message_end", message: assistant }, ctx);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].context.systemPrompt, "FROM CTX");
    assert.deepEqual(calls[0].context.messages.slice(0, 2), [user, assistant]);
    assert.equal(calls[0].context.messages.length, 3);
    const saved = JSON.parse(fs.readFileSync(predictionPath(root), "utf8"));
    assert.equal(saved.text, "按建议改");
  } finally {
    removeRoot(root);
  }
});

// ---------------------------------------------------------------------------
// 3. Generation conditions
// ---------------------------------------------------------------------------

test("does not generate on aborted, errored, non-stop, missing-assistant or unavailable-branch turns", async () => {
  // aborted event
  {
    const root = makeRoot();
    try {
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root });
      const { ctx, calls } = createCtx(normalBranch());
      await emitCaptured(fake, ctx);
      await settle(fake, ctx, { type: "agent_settled", aborted: true });
      await flush();
      assert.equal(calls.length, 0);
      assert.equal(fs.existsSync(predictionPath(root)), false);
    } finally {
      removeRoot(root);
    }
  }
  // error stopReason
  {
    const root = makeRoot();
    try {
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root });
      const branch = [userEntry("u1", "hi"), assistantEntry("a1", { stopReason: "error", text: "boom" })];
      const { ctx, calls } = createCtx(branch);
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      await flush();
      assert.equal(calls.length, 0);
      assert.equal(fs.existsSync(predictionPath(root)), false);
    } finally {
      removeRoot(root);
    }
  }
  // non-stop stopReason (length / toolUse / aborted)
  for (const stopReason of ["length", "toolUse", "aborted"]) {
    const root = makeRoot();
    try {
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root });
      const branch = [userEntry("u1", "hi"), assistantEntry("a1", { stopReason })];
      const { ctx, calls } = createCtx(branch);
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      await flush();
      assert.equal(calls.length, 0, stopReason);
      assert.equal(fs.existsSync(predictionPath(root)), false, stopReason);
    } finally {
      removeRoot(root);
    }
  }
  // no assistant
  {
    const root = makeRoot();
    try {
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root });
      const { ctx, calls } = createCtx([userEntry("u1", "hi")]);
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      await flush();
      assert.equal(calls.length, 0);
      assert.equal(fs.existsSync(predictionPath(root)), false);
    } finally {
      removeRoot(root);
    }
  }
  // unavailable branch
  {
    const root = makeRoot();
    try {
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root });
      const { ctx, calls } = createCtx(normalBranch(), { branchAvailable: false });
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      await flush();
      assert.equal(calls.length, 0);
      assert.equal(fs.existsSync(predictionPath(root)), false);
    } finally {
      removeRoot(root);
    }
  }
});

test("does not generate while ask_user is pending; generates after answers close it", async () => {
  const root = makeRoot();
  try {
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root });
    const branch = [
      userEntry("u1", "帮我决定"),
      assistantEntry("a1"),
      toolResultEntry("t1", "ask_user", { interventionRequired: true, ask: { askId: "q1", questions: [] } }),
    ];
    assert.equal(hasPendingAskUser(branch), true);
    const { ctx, calls } = createCtx(branch);
    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    await flush();
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(predictionPath(root)), false);

    // request_human_intervention uses the same interventionRequired marker.
    const interventionBranch = [
      userEntry("u1", "帮我操作"),
      assistantEntry("a1"),
      toolResultEntry("t2", "request_human_intervention", { interventionRequired: true, reason: "请点一下" }),
    ];
    assert.equal(hasPendingAskUser(interventionBranch), true);

    // A delivered pi-web.ask.answers custom message closes the pending question.
    branch.push(customMessageEntry("m1", "pi-web.ask.answers", { askId: "q1" }, "answers"));
    assert.equal(hasPendingAskUser(branch), false);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);
    assert.equal(calls.length, 1);
  } finally {
    removeRoot(root);
  }
});

test("does not generate while the orchestrator settle gate is rejecting; allows after a state reset", async () => {
  const root = makeRoot();
  try {
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root });
    const gateBranch = [
      ...normalBranch(),
      customMessageEntry("g1", "orch_settle_gate", undefined, "[SETTLE_GATE 1/6]\nOpen tasks remain"),
    ];
    assert.equal(isGateRejecting(gateBranch), true);
    const { ctx, calls } = createCtx(gateBranch);
    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    await flush();
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(predictionPath(root)), false);

    // Real orchestrator pass writes orch_task_state with settleRetries 0 after the last gate message.
    gateBranch.push(customEntry("s1", "orch_task_state", { settleRetries: 0, tasksVerified: true, tasks: [] }));
    assert.equal(isGateRejecting(gateBranch), false);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);
    assert.equal(calls.length, 1);

    // A new user message also moves past an old gate rejection.
    const oldGateThenNewTurn = [
      ...gateBranch,
      customMessageEntry("g2", "orch_settle_gate", undefined, "[SETTLE_GATE 2/6]"),
      userEntry("u2", "继续"),
      assistantEntry("a2"),
    ];
    assert.equal(isGateRejecting(oldGateThenNewTurn), false);
  } finally {
    removeRoot(root);
  }
});

test("does not generate while a background task is running; allows after terminal event or notification", async () => {
  const root = makeRoot();
  try {
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root });
    const branch = [
      userEntry("u1", "跑一下构建"),
      toolResultEntry("t1", "bg_run", { task: { id: "bg-1", name: "build", status: "running" } }),
      assistantEntry("a1"),
    ];
    assert.deepEqual(analyzeBackgroundWork(branch, new Set()), { running: true, uncertain: false });
    const { ctx, calls } = createCtx(branch);
    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    await flush();
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(predictionPath(root)), false);

    // Live terminal event clears the running task even before its notification is in the branch.
    fake.pi.events.emit("pi-background-tasks:terminal:v1", {
      schema_version: "pi-background-tasks.extension-terminal.v1",
      task: { id: "bg-1", name: "build", status: "completed" },
    });
    await settle(fake, ctx);
    assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);
    assert.equal(calls.length, 1);

    // A terminal notification entry alone also clears the task.
    const notifiedBranch = [
      userEntry("u1", "跑一下"),
      toolResultEntry("t1", "bg_run", { task: { id: "bg-2", status: "running" } }),
      customMessageEntry(
        "n1",
        "background-task-notification",
        { id: "bg-2", status: "completed" },
        "<background-task-notification><task-id>bg-2</task-id></background-task-notification>",
      ),
      assistantEntry("a2"),
    ];
    assert.deepEqual(analyzeBackgroundWork(notifiedBranch, new Set()), { running: false, uncertain: false });

    // A stale orch_task_state activeBgTaskIds entry must not re-add a task already ended by notification.
    const staleOrchBranch = [
      userEntry("u1", "跑一下"),
      customEntry("s1", "orch_task_state", { activeBgTaskIds: ["bg-9"] }),
      toolResultEntry("t1", "bg_run", { task: { id: "bg-9", status: "running" } }),
      customMessageEntry("n9", "background-task-notification", { id: "bg-9", status: "completed" }),
      assistantEntry("a9"),
    ];
    assert.deepEqual(analyzeBackgroundWork(staleOrchBranch, new Set()), { running: false, uncertain: false });

    // Unknown status / malformed task result is treated as uncertain (block generation).
    const unknownBranch = [
      userEntry("u1", "跑一下"),
      toolResultEntry("t1", "bg_run", { task: { id: "bg-3", status: "mystery" } }),
      assistantEntry("a1"),
    ];
    assert.equal(analyzeBackgroundWork(unknownBranch, new Set()).uncertain, true);
    const malformedBranch = [
      userEntry("u1", "跑一下"),
      toolResultEntry("t1", "bg_run", {}),
      assistantEntry("a1"),
    ];
    assert.equal(analyzeBackgroundWork(malformedBranch, new Set()).uncertain, true);
  } finally {
    removeRoot(root);
  }
});

// ---------------------------------------------------------------------------
// 4. Toggle command and config file
// ---------------------------------------------------------------------------

test("/suggest off stops requests and deletes the file; /suggest on restores; config uses atomic temp+rename", async () => {
  const root = makeRoot();
  try {
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => 5000 });
    const branch = normalBranch();
    const { ctx, calls, ui } = createCtx(branch);
    const command = fake.commands.get("suggest");
    assert.ok(command, "suggest command registered");

    await command.handler("status", ctx);
    assert.match(ui.statuses.xh_suggest, /开启/);
    assert.equal(ui.notifications.length, 0);

    await command.handler("off", ctx);
    const configDir = path.join(root, "xh-config");
    const configPath = path.join(configDir, "xh-suggest.json");
    const afterOff = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(afterOff.values.enabled, false);
    assert.equal(afterOff.values.delaySeconds, 0);
    assert.equal(typeof afterOff.updatedAt, "number");
    assert.deepEqual(fs.readdirSync(configDir).filter((name) => name.endsWith(".tmp")), []);
    assert.deepEqual(fs.readdirSync(root).filter((name) => name.endsWith(".tmp")), []);
    assert.match(ui.statuses.xh_suggest, /关闭/);

    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    await flush();
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(predictionPath(root)), false);

    await command.handler("on", ctx);
    const afterOn = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(afterOn.values.enabled, true);
    assert.equal(afterOn.values.delaySeconds, 0);
    assert.match(ui.statuses.xh_suggest, /开启/);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);
    assert.equal(calls.length, 1);

    // /suggest off removes this session's prediction file.
    await command.handler("off", ctx);
    assert.equal(fs.existsSync(predictionPath(root)), false);
    await command.handler("on", ctx);
    await flush();
    assert.equal(ui.notifications.length, 0);
  } finally {
    removeRoot(root);
  }
});

test("missing or corrupt config defaults to enabled without throwing; persisted off is honored", async () => {
  // missing file => enabled
  {
    const root = makeRoot();
    try {
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root });
      const { ctx, calls } = createCtx(normalBranch());
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);
      assert.equal(calls.length, 1);
    } finally {
      removeRoot(root);
    }
  }
  // corrupt file => enabled, no throw
  for (const corrupt of ["{not json", "null", JSON.stringify({ enabled: "yes" }), "[1,2]"]) {
    const root = makeRoot();
    try {
      fs.writeFileSync(path.join(root, "xh-suggest.json"), corrupt, "utf8");
      assert.equal(readEnabledConfig(path.join(root, "xh-suggest.json")), true);
      const fake = createFakePi();
      assert.doesNotThrow(() => createXhSuggest(fake.pi, { piAgentRoot: root }));
      const { ctx, calls } = createCtx(normalBranch());
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);
      assert.equal(calls.length, 1);
    } finally {
      removeRoot(root);
    }
  }
  // persisted off at startup => disabled
  {
    const root = makeRoot();
    try {
      fs.writeFileSync(path.join(root, "xh-suggest.json"), JSON.stringify({ enabled: false }), "utf8");
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root });
      const { ctx, calls, ui } = createCtx(normalBranch());
      await fake.emit("session_start", { type: "session_start" }, ctx);
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      await flush();
      assert.equal(calls.length, 0);
      assert.equal(fs.existsSync(predictionPath(root)), false);
      assert.match(ui.statuses.xh_suggest, /关闭/);
    } finally {
      removeRoot(root);
    }
  }
});

// ---------------------------------------------------------------------------
// 5. File channel: overwrite, deletion, stale cleanup, path safety
// ---------------------------------------------------------------------------

test("same session regenerates and overwrites the prediction file atomically", async () => {
  const root = makeRoot();
  try {
    let nowMs = 1000;
    const texts = ["提交", "按建议改"];
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => nowMs });
    const branch = normalBranch();
    const { ctx, calls } = createCtx(branch, {
      streamFactory: () => textStream(texts.shift() ?? "提交"),
    });
    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);
    let saved = JSON.parse(fs.readFileSync(predictionPath(root), "utf8"));
    assert.equal(saved.text, "提交");
    assert.equal(saved.forEntryId, "a1");
    assert.equal(saved.createdAt, 1000);

    nowMs = 2000;
    branch.push(userEntry("u2", "再调整一下"));
    branch.push(assistantEntry("a2", { text: "调整好了" }));
    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => calls.length === 2 && fs.existsSync(predictionPath(root))), true);
    assert.equal(await waitFor(() => JSON.parse(fs.readFileSync(predictionPath(root), "utf8")).forEntryId === "a2"), true);
    saved = JSON.parse(fs.readFileSync(predictionPath(root), "utf8"));
    assert.deepEqual(saved, {
      sessionId: "session-1",
      text: "按建议改",
      forEntryId: "a2",
      lastUserEntryId: "u2",
      createdAt: 2000,
    });
    assert.deepEqual(fs.readdirSync(nextDir(root)), ["session-1.json"]);
  } finally {
    removeRoot(root);
  }
});

test("new input, before_agent_start and compaction delete the session prediction file", async () => {
  const events = [
    { name: "input", event: "input", payload: { type: "input", text: "新消息", source: "interactive" } },
    {
      name: "before_agent_start",
      event: "before_agent_start",
      payload: { type: "before_agent_start", systemPrompt: "S", messageType: "user", prompt: "新消息" },
    },
    { name: "session_before_compact", event: "session_before_compact", payload: { type: "session_before_compact" } },
    { name: "session_compact", event: "session_compact", payload: { type: "session_compact" } },
  ];
  for (const item of events) {
    const root = makeRoot();
    try {
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root });
      const { ctx } = createCtx(normalBranch());
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true, item.name);
      await fake.emit(item.event, item.payload, ctx);
      assert.equal(fs.existsSync(predictionPath(root)), false, item.name);
    } finally {
      removeRoot(root);
    }
  }
});

test("session_start cleanup deletes files older than 24h and keeps fresh ones", async () => {
  const root = makeRoot();
  try {
    const fixedNow = 1_800_000_000_000;
    const dir = nextDir(root);
    fs.mkdirSync(dir, { recursive: true });
    const oldFile = path.join(dir, "old.json");
    const freshFile = path.join(dir, "fresh.json");
    const oldTmp = path.join(dir, "old.json.123.tmp");
    const freshTmp = path.join(dir, "fresh.json.123.tmp");
    for (const file of [oldFile, freshFile, oldTmp, freshTmp]) fs.writeFileSync(file, "{}", "utf8");
    const setAge = (file: string, ageMs: number) => {
      const date = new Date(fixedNow - ageMs);
      fs.utimesSync(file, date, date);
    };
    setAge(oldFile, STALE_PREDICTION_MS + 60 * 60 * 1000);
    setAge(freshFile, STALE_PREDICTION_MS - 60 * 60 * 1000);
    setAge(oldTmp, STALE_PREDICTION_MS + 2 * 60 * 60 * 1000);
    setAge(freshTmp, STALE_PREDICTION_MS - 2 * 60 * 60 * 1000);

    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => fixedNow });
    const { ctx, ui } = createCtx(normalBranch());
    await fake.emit("session_start", { type: "session_start" }, ctx);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(oldTmp), false);
    assert.equal(fs.existsSync(freshFile), true);
    assert.equal(fs.existsSync(freshTmp), true);
    assert.match(ui.statuses.xh_suggest, /开启/);
  } finally {
    removeRoot(root);
  }
});

test("sessionId containing path characters or invalid characters is rejected and writes nothing", async () => {
  for (const bad of ["..", "../evil", "a/b", "a\\b", "bad..id", "", "a b", "a.b"]) {
    assert.equal(isValidSessionId(bad), false, bad);
  }
  assert.equal(isValidSessionId("aB_1-2"), true);

  const root = makeRoot();
  try {
    for (const bad of ["..", "../evil", "a/b", "a\\b", "bad..id"]) {
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root });
      const { ctx, calls } = createCtx(normalBranch(), { sessionId: bad });
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      await flush();
      assert.equal(calls.length, 0, bad);
    }
    assert.equal(fs.existsSync(nextDir(root)), false);
    assert.equal(fs.existsSync(path.join(root, "evil.json")), false);
    // Batch 7: extension load writes its schema (and makeRoot pins delaySeconds) under xh-config only.
    assert.deepEqual(fs.readdirSync(root), ["xh-config"]);
  } finally {
    removeRoot(root);
  }
});

// ---------------------------------------------------------------------------
// 6. Invalidation, single-flight, timeout / errors
// ---------------------------------------------------------------------------

test("in-flight request is aborted on input/before_agent_start/compaction/model_select and leaves no file or temp file", async () => {
  const events = [
    { name: "input", event: "input", payload: { type: "input", text: "新消息", source: "interactive" } },
    {
      name: "before_agent_start",
      event: "before_agent_start",
      payload: { type: "before_agent_start", systemPrompt: "S", messageType: "user", prompt: "新消息" },
    },
    { name: "session_before_compact", event: "session_before_compact", payload: { type: "session_before_compact" } },
    { name: "session_compact", event: "session_compact", payload: { type: "session_compact" } },
    {
      name: "model_select",
      event: "model_select",
      payload: { type: "model_select", model: TEST_MODEL, previousModel: undefined, source: "set" },
    },
  ];
  for (const item of events) {
    const root = makeRoot();
    try {
      const debugLogs: string[] = [];
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root, debugLog: (message) => debugLogs.push(message) });
      const gated = createGatedStream("提交");
      const { ctx, calls, ui } = createCtx(normalBranch(), { streamFactory: gated.factory });
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      assert.equal(await waitFor(() => calls.length === 1), true, item.name);
      assert.equal(calls[0].options.signal.aborted, false, item.name);

      await fake.emit(item.event, item.payload, ctx);
      assert.equal(calls[0].options.signal.aborted, true, item.name);

      gated.release();
      await flush();
      assert.equal(fs.existsSync(predictionPath(root)), false, item.name);
      if (fs.existsSync(nextDir(root))) {
        assert.deepEqual(fs.readdirSync(nextDir(root)).filter((name) => name.endsWith(".tmp")), [], item.name);
      }
      assert.equal(fake.usage.length, 0, item.name);
      assert.equal(ui.notifications.length, 0, item.name);
      assert.equal(debugLogs.length, 1, item.name);
    } finally {
      removeRoot(root);
    }
  }
});

test("only one side request runs per session; a newer settle supersedes the older in-flight request", async () => {
  const root = makeRoot();
  try {
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => 7000, debugLog: () => {} });
    const first = createGatedStream("提交");
    const second = createGatedStream("按建议改");
    let count = 0;
    const branch = normalBranch();
    const { ctx, calls } = createCtx(branch, {
      streamFactory: () => {
        count += 1;
        return count === 1 ? first.factory() : second.factory();
      },
    });
    await emitCaptured(fake, ctx);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => calls.length === 1), true);

    branch.push(assistantEntry("a2", { text: "再改一点" }));
    await settle(fake, ctx);
    assert.equal(await waitFor(() => calls.length === 2), true);
    assert.equal(calls[0].options.signal.aborted, true);
    assert.equal(calls[1].options.signal.aborted, false);

    second.release();
    assert.equal(await waitFor(() => fs.existsSync(predictionPath(root))), true);
    let saved = JSON.parse(fs.readFileSync(predictionPath(root), "utf8"));
    assert.equal(saved.text, "按建议改");
    assert.equal(saved.forEntryId, "a2");

    // The superseded request completing late must not overwrite the newer file.
    first.release();
    await flush();
    saved = JSON.parse(fs.readFileSync(predictionPath(root), "utf8"));
    assert.equal(saved.text, "按建议改");
    assert.equal(saved.forEntryId, "a2");
    assert.equal(fake.usage.length, 1);
  } finally {
    removeRoot(root);
  }
});

test("timeout and provider failures abandon silently without a file or ui.notify", async () => {
  // timeout with injected timer
  {
    const root = makeRoot();
    try {
      let scheduled: { fn: () => void; ms: number } | null = null;
      let cleared = 0;
      const debugLogs: string[] = [];
      const fake = createFakePi();
      createXhSuggest(fake.pi, {
        piAgentRoot: root,
        debugLog: (message) => debugLogs.push(message),
        setTimeout: (fn, ms) => {
          scheduled = { fn, ms };
          return { unref() { return this; } };
        },
        clearTimeout: () => {
          cleared += 1;
        },
      });
      const { ctx, calls, ui } = createCtx(normalBranch(), {
        streamFactory: () =>
          (async function* () {
            await new Promise(() => {});
          })(),
      });
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      assert.equal(await waitFor(() => calls.length === 1 && scheduled !== null), true);
      assert.equal(scheduled!.ms, SUGGESTION_TIMEOUT_MS);
      assert.equal(SUGGESTION_TIMEOUT_MS, 8000);
      scheduled!.fn();
      await flush();
      assert.equal(calls[0].options.signal.aborted, true);
      assert.equal(fs.existsSync(predictionPath(root)), false);
      assert.equal(ui.notifications.length, 0);
      assert.equal(debugLogs.length, 1);
      assert.match(debugLogs[0], /timed out/);
      assert.ok(cleared >= 1);
    } finally {
      removeRoot(root);
    }
  }
  // provider error event
  {
    const root = makeRoot();
    try {
      const debugLogs: string[] = [];
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root, debugLog: (message) => debugLogs.push(message) });
      const { ctx, calls, ui } = createCtx(normalBranch(), {
        streamFactory: () =>
          (async function* () {
            yield { type: "error", reason: "error", error: { errorMessage: "upstream boom" } };
          })(),
      });
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      assert.equal(await waitFor(() => debugLogs.length === 1), true);
      assert.equal(calls.length, 1);
      assert.equal(fs.existsSync(predictionPath(root)), false);
      assert.equal(ui.notifications.length, 0);
      assert.match(debugLogs[0], /failed/);
    } finally {
      removeRoot(root);
    }
  }
  // synchronous throw from streamSimple
  {
    const root = makeRoot();
    try {
      const debugLogs: string[] = [];
      const fake = createFakePi();
      createXhSuggest(fake.pi, { piAgentRoot: root, debugLog: (message) => debugLogs.push(message) });
      const { ctx, ui } = createCtx(normalBranch(), {
        streamFactory: () => {
          throw new Error("sync boom");
        },
      });
      await emitCaptured(fake, ctx);
      await settle(fake, ctx);
      assert.equal(await waitFor(() => debugLogs.length === 1), true);
      assert.equal(fs.existsSync(predictionPath(root)), false);
      assert.equal(ui.notifications.length, 0);
      assert.match(debugLogs[0], /failed/);
    } finally {
      removeRoot(root);
    }
  }
});

// ---------------------------------------------------------------------------
// The final reply belongs to the prediction request, exactly once
// ---------------------------------------------------------------------------

test("the side request is the captured prefix plus this turn's reply; a capture without its own reply is not used", async () => {
  const root = makeRoot();
  try {
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root });
    const branch: any[] = normalBranch();
    const { ctx, calls } = createCtx(branch);
    const context = () => fake.emit("context_with_system", { type: "context_with_system", messages: fullTranscriptMessages().slice(0, 2) }, ctx);
    const end = (message: any) => fake.emit("message_end", { type: "message_end", message }, ctx);

    await context();
    await end(branch[1].message);
    await settle(fake, ctx);
    assert.equal(await waitFor(() => calls.length === 1), true);
    assert.deepEqual(calls[0].context.messages.slice(0, -1), [mainUserMessage, branch[1].message]);

    // A newer reply is on the branch, but the capture still belongs to the older one.
    branch.push(assistantEntry("a2", { text: "又改了", timestamp: 5000 }));
    await settle(fake, ctx);
    await flush();
    assert.equal(calls.length, 1, "stale reply");

    // Captured, but this request never got a reply.
    await context();
    await settle(fake, ctx);
    await flush();
    assert.equal(calls.length, 1, "no reply");

    // Another session never sees this capture.
    await end(branch[2].message);
    const other = createCtx(branch, { sessionId: "session-2" });
    await settle(fake, other.ctx);
    await flush();
    assert.equal(other.calls.length, 0, "other session");
  } finally {
    removeRoot(root);
  }
});

test("/suggest 改开关：带 BOM 的配置照常保留其余设置；写坏的配置不动并提示", async () => {
  const root = makeRoot();
  try {
    const fake = createFakePi();
    createXhSuggest(fake.pi, { piAgentRoot: root, now: () => 5000 });
    const { ctx, ui } = createCtx(normalBranch());
    const command = fake.commands.get("suggest");
    const configPath = path.join(root, "xh-config", "xh-suggest.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, "\ufeff" + JSON.stringify({ values: { maxChars: 33 }, note: "keep" }));
    await command.handler("off", ctx);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), { values: { maxChars: 33, enabled: false }, note: "keep", updatedAt: 5000 });
    fs.writeFileSync(configPath, '{"values": {"maxChars": 33,');
    await command.handler("on", ctx);
    assert.equal(fs.readFileSync(configPath, "utf8"), '{"values": {"maxChars": 33,');
    assert.match(JSON.stringify(ui.notifications), /没有改动/);
  } finally {
    removeRoot(root);
  }
});
