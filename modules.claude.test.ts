// 拆分后补的用例：两种随机对跑很难碰到的情况。运行：node --test modules.claude.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createXhSuggest } from "./index.ts";

function setup(branch: any[]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xh-suggest-modules-"));
  fs.mkdirSync(path.join(root, "xh-config"));
  fs.writeFileSync(path.join(root, "xh-config", "xh-suggest.json"), '{"values":{"delaySeconds":0}}');
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  let onTerminal: (payload: unknown) => void = () => {};
  const contexts: any[] = [];
  const pi: any = {
    on: (name: string, handler: any) => handlers.set(name, handler),
    events: { on: (_channel: string, handler: any) => ((onTerminal = handler), () => {}) },
    registerCommand() {},
  };
  const ctx: any = {
    sessionManager: { getSessionId: () => "s1", getBranch: () => branch },
    getSystemPrompt: () => "",
    model: { provider: "p", id: "m" },
    modelRegistry: {
      streamSimple(_model: any, context: any) {
        contexts.push(context);
        return (async function* () {})();
      },
    },
  };
  createXhSuggest(pi, { piAgentRoot: root, env: {}, debugLog: () => {} });
  return {
    contexts,
    emit: (name: string, event: any = {}) => handlers.get(name)!(event, ctx),
    terminal: (payload: unknown) => onTerminal(payload),
    /** 主对话发一次请求、收到回复、这一轮结束。 */
    async finishTurn() {
      await handlers.get("context")!({ messages: [branch[0].message] }, ctx);
      await handlers.get("message_end")!({ message: branch.at(-1).message }, ctx);
      await handlers.get("agent_settled")!({}, ctx);
      await new Promise((resolve) => setImmediate(resolve));
    },
    dispose: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

const user = { type: "message", id: "u1", message: { role: "user", content: "跑构建", timestamp: 1 } };
const reply = { type: "message", id: "a1", message: { role: "assistant", content: "在跑了", stopReason: "stop", timestamp: 3 } };

test("后台任务频道报的状态还是“运行中”，不算结束，不预测；报结束后才预测", async () => {
  const task = { id: "b1", status: "running" };
  const run = { type: "message", id: "t1", message: { role: "toolResult", toolName: "bg_run", details: { task }, timestamp: 2 } };
  const s = setup([user, run, reply]);
  try {
    s.terminal({ task });
    await s.finishTurn();
    assert.equal(s.contexts.length, 0);
    s.terminal({ task: { ...task, status: "completed" } });
    await s.finishTurn();
    assert.equal(s.contexts.length, 1);
  } finally {
    s.dispose();
  }
});

test("换了模型或切了分支，不再用之前记下的系统提示词", async () => {
  for (const change of ["model_select", "session_tree"]) {
    const s = setup([user, reply]);
    try {
      await s.emit("before_agent_start", { systemPrompt: "旧提示词" });
      await s.finishTurn();
      await s.emit(change);
      await s.finishTurn();
      assert.deepEqual(s.contexts.map((context) => context.systemPrompt), ["旧提示词", ""], change);
    } finally {
      s.dispose();
    }
  }
});
