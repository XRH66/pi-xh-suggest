// 什么时候预测下一句、问什么、写到哪。运行：node --test index.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { analyzeBackgroundWork } from "./backgroundWork.ts";
import { STALE_PREDICTION_MS } from "./predictionStore.ts";
import { hasPendingAskUser, isGateRejecting } from "./sessionHold.ts";
import { NEXT_PROMPT_INSTRUCTION, XH_SUGGEST_SHORT_SYSTEM_PROMPT } from "./suggestionText.ts";
import { MODEL, OTHER_MODEL, USAGE, newGate, normalBranch, start, assistantEntry, customEntry, customMessageEntry, errorStream, textStream, toolResultEntry, userEntry } from "./testKit.ts";

const NOW = 1_800_000_000_000;

test("一轮正常结束：接在主对话那次请求后面问一句，写下预测，记进用量", async () => {
  const s = start({ deps: { now: () => NOW } });
  const [user, reply] = s.branch.map((entry) => entry.message);
  await s.emit("context", { messages: [user] });
  await s.finishTurn();
  assert.deepEqual(s.saved(), { sessionId: "session-1", text: "提交", forEntryId: "a1", lastUserEntryId: "u1", createdAt: NOW });
  assert.deepEqual(fs.readdirSync(s.nextDir), ["session-1.json"], "不留临时文件");

  assert.equal(s.calls.length, 1);
  const { model, context, options: { signal, ...options } } = s.calls[0];
  assert.equal(model, MODEL);
  assert.equal(context.systemPrompt, "MAIN SYSTEM PROMPT\n\nTOOL SECTION\n\nEXTRA SECTION");
  assert.deepEqual(context.messages, [user, reply, { role: "user", content: NEXT_PROMPT_INSTRUCTION, timestamp: NOW }]);
  assert.deepEqual(context.tools.map((tool: any) => tool.name), ["bash", "read"]);
  assert.equal(signal.aborted, false);
  assert.deepEqual(options, { maxTokens: 60, reasoning: "off", cacheRetention: "none", disableContinuation: true, sessionId: "session-1" });

  assert.equal(s.usage.length, 1);
  const { note, ...usage } = s.usage[0];
  assert.equal(typeof note, "string");
  assert.deepEqual(usage, { kind: "xh-suggest", provider: "deepseek", model: "deepseek-flash", usage: USAGE });
  assert.deepEqual(s.notifications, []);
});

test("只拿得到不带系统提示的请求时，向 Pi 要；Pi 给不出就用这一轮开始时记下的，换了模型或切了分支就不再用", async () => {
  const promptAfter = async (piPrompt: string, change?: string) => {
    const s = start();
    s.ctx.getSystemPrompt = () => piPrompt;
    await s.emit("before_agent_start", { systemPrompt: "这一轮的提示词" });
    if (change) await s.emit(change);
    await s.emit("context", { messages: [s.branch[0].message] });
    await s.reply();
    await s.settle();
    assert.deepEqual(s.calls[0].context.messages.slice(0, -1), s.branch.map((entry) => entry.message));
    return s.calls[0].context.systemPrompt;
  };
  assert.equal(await promptAfter("Pi 给的"), "Pi 给的");
  assert.equal(await promptAfter(""), "这一轮的提示词");
  assert.equal(await promptAfter("", "model_select"), "");
  assert.equal(await promptAfter("", "session_tree"), "");
});

test("只用这一轮回复对应的那次请求；别的会话看不到它", async () => {
  const s = start();
  await s.finishTurn();
  assert.equal(s.calls.length, 1);
  s.branch.push(assistantEntry("a2", { text: "又改了", timestamp: 5000 }));
  await s.settle();
  assert.equal(s.calls.length, 1, "记下的还是上一条回复的请求");
  await s.request();
  await s.settle();
  assert.equal(s.calls.length, 1, "这次请求还没有回复");
  await s.reply();
  await s.settle({}, s.newCtx("session-2"));
  assert.equal(s.calls.length, 1, "别的会话");
  await s.settle();
  assert.equal(s.calls.length, 2);
});

test("中止、出错、没说完、没有回复或读不到会话时不预测", async () => {
  const branches = ["error", "length", "toolUse", "aborted"].map((stopReason) => [userEntry("u1", "hi"), assistantEntry("a1", { stopReason })]);
  for (const branch of [...branches, [userEntry("u1", "hi")], null]) {
    const s = start({ branch });
    await s.finishTurn();
    assert.equal(s.calls.length, 0, JSON.stringify(branch?.at(-1)?.message));
  }
  const aborted = start();
  await aborted.finishTurn({ aborted: true });
  assert.equal(aborted.calls.length, 0);
});

test("在等用户回答时不预测，答完再预测", async () => {
  const s = start({ branch: [...normalBranch(), toolResultEntry("t1", "ask_user", { interventionRequired: true, ask: { askId: "q1", questions: [] } })] });
  await s.finishTurn();
  assert.equal(s.calls.length, 0);
  s.branch.push(customMessageEntry("m1", "pi-web.ask.answers", { askId: "q1" }, "answers"));
  await s.settle();
  assert.equal(s.calls.length, 1);
  assert.equal(hasPendingAskUser([toolResultEntry("t2", "request_human_intervention", { interventionRequired: true, reason: "请点一下" })]), true);
});

test("收尾检查没过时不预测，过了或用户又说了话就行", async () => {
  const s = start({ branch: [...normalBranch(), customMessageEntry("g1", "orch_settle_gate", undefined, "[SETTLE_GATE 1/6]\nOpen tasks remain")] });
  await s.finishTurn();
  assert.equal(s.calls.length, 0);
  assert.equal(isGateRejecting([...s.branch, userEntry("u2", "继续"), assistantEntry("a2")]), false);
  s.branch.push(customEntry("s1", "orch_task_state", { settleRetries: 0, tasksVerified: true, tasks: [] }));
  await s.settle();
  assert.equal(s.calls.length, 1);
});

test("后台任务还在跑时不预测，报了结束才预测", async () => {
  const s = start({ branch: [userEntry("u1", "跑一下构建"), toolResultEntry("t1", "bg_run", { task: { id: "bg-1", name: "build", status: "running" } }), assistantEntry("a1")] });
  s.terminal({ id: "bg-1", status: "running" });
  await s.finishTurn();
  assert.equal(s.calls.length, 0);
  s.terminal({ id: "bg-1", status: "completed" });
  await s.settle();
  assert.equal(s.calls.length, 1);
});

test("从会话记录看后台任务：有结束通知就算结束；认不出的状态算说不准", () => {
  const started = (task: any) => toolResultEntry("t1", "bg_run", task ? { task } : {});
  const ended = customMessageEntry("n1", "background-task-notification", { id: "bg-1", status: "completed" });
  const check = (...entries: any[]) => analyzeBackgroundWork([userEntry("u1", "跑一下"), ...entries, assistantEntry("a1")], new Set());
  assert.deepEqual(check(started({ id: "bg-1", status: "running" })), { running: true, uncertain: false });
  assert.deepEqual(check(started({ id: "bg-1", status: "running" }), ended), { running: false, uncertain: false });
  assert.deepEqual(check(customEntry("s1", "orch_task_state", { activeBgTaskIds: ["bg-1"] }), started({ id: "bg-1", status: "running" }), ended), { running: false, uncertain: false }, "旧的任务清单不会把它加回来");
  assert.equal(check(started({ id: "bg-1", status: "mystery" })).uncertain, true);
  assert.equal(check(started(null)).uncertain, true);
});

test("同一会话下一轮的预测盖掉上一轮的", async () => {
  const s = start({ stream: (call) => textStream(call === 1 ? "提交" : "按建议改") });
  await s.finishTurn();
  s.branch.push(userEntry("u2", "再调整一下"), assistantEntry("a2", { text: "调整好了", timestamp: 4000 }));
  await s.finishTurn();
  const { text, forEntryId, lastUserEntryId } = s.saved();
  assert.deepEqual([text, forEntryId, lastUserEntryId], ["按建议改", "a2", "u2"]);
  assert.deepEqual(fs.readdirSync(s.nextDir), ["session-1.json"]);
});

test("用户发了消息、开始新一轮、压缩：写好的预测删掉，还没回来的作废；换模型只作废", async () => {
  for (const name of ["input", "before_agent_start", "session_before_compact", "session_compact", "model_select"]) {
    const done = start();
    await done.finishTurn();
    await done.emit(name);
    assert.equal(done.saved() === null, name !== "model_select", name);

    const { gate, open } = newGate();
    const s = start({ stream: () => textStream("提交", { gate }) });
    await s.finishTurn();
    assert.equal(s.calls[0].options.signal.aborted, false, name);
    await s.emit(name);
    assert.equal(s.calls[0].options.signal.aborted, true, name);
    open();
    await s.flush();
    assert.equal(s.saved(), null, name);
    assert.equal(s.usage.length, 0, name);
    assert.equal(s.logs.length, 1, name);
  }
});

test("一个会话同时只问一次：新的来了旧的作废，旧的晚回来也不盖掉新的", async () => {
  const gates = [newGate(), newGate()];
  const s = start({ stream: (call) => textStream(["提交", "按建议改"][call - 1], { gate: gates[call - 1].gate }) });
  await s.finishTurn();
  s.branch.push(assistantEntry("a2", { text: "再改一点" }));
  await s.settle();
  assert.deepEqual(s.calls.map((call) => call.options.signal.aborted), [true, false]);
  gates[1].open();
  await s.flush();
  gates[0].open();
  await s.flush();
  assert.equal(s.saved().text, "按建议改");
  assert.equal(s.usage.length, 1);
});

test("请求出错或直接抛出：不写预测、不打扰用户，只记日志", async () => {
  for (const stream of [() => errorStream("upstream boom"), () => { throw new Error("sync boom"); }]) {
    const s = start({ stream });
    await s.finishTurn();
    assert.equal(s.saved(), null);
    assert.deepEqual(s.notifications, []);
    assert.equal(s.logs.length, 1);
    assert.match(s.logs[0], /failed/);
  }
});

/** 手动拨的定时器：timers 里是还没到点的，fire 让第一个到点。 */
function manualTimers() {
  const timers: Array<{ ms: number; fn: () => void }> = [];
  return {
    timers,
    fire: () => timers.shift()!.fn(),
    deps: {
      setTimeout: (fn: () => void, ms: number) => {
        const timer = { ms, fn, unref() {} };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (timer: any) => { if (timers.includes(timer)) timers.splice(timers.indexOf(timer), 1); },
    },
  };
}

test("先等设定的秒数再问，问了之后按设定的时间算超时", async () => {
  const { timers, fire, deps } = manualTimers();
  const s = start({ values: { delaySeconds: 5, timeoutSeconds: 9 }, stream: () => textStream("提交", { gate: new Promise(() => {}) }), deps });
  await s.finishTurn();
  assert.equal(s.calls.length, 0);
  assert.deepEqual(timers.map((timer) => timer.ms), [5000]);
  fire();
  await s.flush();
  assert.equal(s.calls.length, 1);
  assert.deepEqual(timers.map((timer) => timer.ms), [9000]);
  fire();
  await s.flush();
  assert.equal(s.calls[0].options.signal.aborted, true);
  assert.equal(s.saved(), null);
  assert.deepEqual(s.notifications, []);
  assert.match(s.logs[0], /timed out/);
});

test("等的时候用户发了消息或开始新一轮：不再问", async () => {
  for (const name of ["input", "before_agent_start"]) {
    const { timers, deps } = manualTimers();
    const s = start({ values: { delaySeconds: 4 }, deps });
    await s.finishTurn();
    assert.equal(timers.length, 1);
    await s.emit(name);
    assert.deepEqual(timers, [], name);
    assert.equal(s.calls.length, 0, name);
    assert.match(s.logs[0], /invalidated/);
  }
});

test("指定了模型：只带最近 6 轮，工具结果截到 200 字，用短提示，不带工具，不用主对话的缓存", async () => {
  const turns = [1, 2, 3, 4, 5, 6, 7, 8].map((i) => [userEntry("u" + i, "问题" + i, 1000 + i), assistantEntry("a" + i, { text: "回答" + i, timestamp: 2000 + i })]);
  turns[7].splice(1, 0, toolResultEntry("t1", "read", undefined, "x".repeat(500), 1508));
  const s = start({ values: { model: "other/model-x" }, branch: turns.flat(), stream: () => textStream("按建议改", { model: OTHER_MODEL }) });
  await s.finishTurn();
  assert.deepEqual(s.finds, ["other/model-x"]);
  const { model, context, options } = s.calls[0];
  assert.equal(model, OTHER_MODEL);
  assert.equal(context.systemPrompt, XH_SUGGEST_SHORT_SYSTEM_PROMPT);
  assert.equal(context.tools, undefined);
  assert.equal(options.sessionId, undefined);
  const texts = context.messages.map((message: any) => `${message.role}：${typeof message.content === "string" ? message.content : message.content[0].text}`);
  assert.deepEqual(texts, [
    ...[3, 4, 5, 6, 7].flatMap((i) => [`user：问题${i}`, `assistant：回答${i}`]),
    "user：问题8", "user：" + "x".repeat(200), "assistant：回答8", "user：" + NEXT_PROMPT_INSTRUCTION,
  ]);
  assert.equal(s.saved().text, "按建议改");
  assert.deepEqual([s.usage[0].provider, s.usage[0].model], ["other", "model-x"]);
});

test("指定的模型找不到、没登录或请求出错：安静跳过，不退回主模型", async () => {
  const cases: Array<[string, Parameters<typeof start>[0], RegExp]> = [
    ["找不到", { values: { model: "missing/model" } }, /skip/],
    ["没登录", { values: { model: "other/model-x" }, registry: { find: () => { throw new Error("not logged in"); } } }, /skip/],
    ["老版本 Pi 没有查找", { values: { model: "other/model-x" }, registry: { find: undefined } }, /skip/],
    ["请求出错", { values: { model: "other/model-x" }, stream: () => errorStream("boom") }, /failed/],
  ];
  for (const [name, options, log] of cases) {
    const s = start(options);
    await s.finishTurn();
    assert.equal(s.calls.some((call) => call.model === MODEL), false, name);
    assert.equal(s.saved(), null, name);
    assert.deepEqual(s.notifications, [], name);
    assert.match(s.logs[0], log, name);
  }
});

test("两种模型都按设定的字数和口吻过滤", async () => {
  for (const model of ["", "other/model-x"]) {
    for (const [text, kept] of [["字".repeat(12), true], ["字".repeat(13), false], ["好的，我来处理", false]] as const) {
      const s = start({ values: { model, maxChars: 12 }, stream: () => textStream(text) });
      await s.finishTurn();
      assert.equal(s.calls.length, 1);
      assert.equal(s.saved()?.text ?? null, kept ? text : null, model + text);
    }
  }
});

test("启动时清掉一天以前的预测，新的留着", async () => {
  const s = start({ deps: { now: () => NOW } });
  fs.mkdirSync(s.nextDir, { recursive: true });
  for (const [name, age] of [["old.json", 25], ["old.json.1.tmp", 25], ["fresh.json", 23], ["fresh.json.1.tmp", 23]] as const) {
    const when = new Date(NOW - (STALE_PREDICTION_MS / 24) * age);
    fs.writeFileSync(path.join(s.nextDir, name), "{}");
    fs.utimesSync(path.join(s.nextDir, name), when, when);
  }
  await s.emit("session_start");
  assert.deepEqual(fs.readdirSync(s.nextDir).sort(), ["fresh.json", "fresh.json.1.tmp"]);
});

test("会话编号不合法就不问也不写", async () => {
  for (const sessionId of ["", "..", "../evil", "a/b", "a\\b", "a.b", "a b", "C:", "会话", "x".repeat(129)]) {
    const s = start({ sessionId });
    await s.finishTurn();
    assert.equal(s.calls.length, 0, sessionId);
    assert.deepEqual(fs.readdirSync(s.root), ["xh-config"], sessionId);
  }
});
