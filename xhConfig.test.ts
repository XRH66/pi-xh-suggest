// 本扩展自己的设置项和 /suggest。怎么读、怎么校验是共用的那份，在 xh-resilience 里测。运行：node --test xhConfig.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { modelOptionsFromRegistry } from "./extensionSettings.ts";
import { FOLLOW_SESSION_OPTION } from "./xhConfig.ts";
import { newRoot, readSchema, readValues, start, valuesFile, writeValues } from "./testKit.ts";

const DEFAULTS = { enabled: true, model: "", maxChars: 50, delaySeconds: 2, timeoutSeconds: 8 };

test("加载时写出设置说明；默认值、范围和当前值都在里面", () => {
  const s = start({ values: null, deps: { now: () => 12345 } });
  const schema = readSchema(s.root);
  assert.deepEqual([schema.extension, schema.version, schema.writtenAt], ["xh-suggest", 1, 12345]);
  assert.deepEqual(Object.fromEntries(schema.items.map((item: any) => [item.key, item.default])), DEFAULTS);
  assert.deepEqual(schema.items.filter((item: any) => item.type === "number").map((item: any) => [item.key, item.min, item.max]), [["maxChars", 10, 120], ["delaySeconds", 0, 10], ["timeoutSeconds", 3, 30]]);
  for (const item of schema.items) {
    assert.ok(item.label && item.help, item.key);
    assert.equal(item.applies, "next_turn");
    assert.deepEqual(schema.effective[item.key], { value: item.default, source: "default" });
  }
});

test("模型可选项在会话开始时按登录情况列出，第一项是跟随当前会话；列不出来就只剩它", async () => {
  const models = [
    { provider: "deepseek", id: "deepseek-flash", name: "DeepSeek Flash" },
    { provider: "anthropic", id: "claude-sonnet", name: "Claude Sonnet" },
    { provider: "deepseek", id: "deepseek-flash", name: "重复的" },
  ];
  const s = start({ registry: { getAvailable: () => models } });
  await s.emit("session_start");
  assert.deepEqual(readSchema(s.root).items.find((item: any) => item.key === "model").options, [
    FOLLOW_SESSION_OPTION,
    { value: "deepseek/deepseek-flash", label: "DeepSeek Flash（deepseek/deepseek-flash）" },
    { value: "anthropic/claude-sonnet", label: "Claude Sonnet（anthropic/claude-sonnet）" },
  ]);
  for (const registry of [undefined, null, { getAvailable: () => "nope" }, { getAvailable: () => { throw new Error("boom"); } }]) assert.deepEqual(modelOptionsFromRegistry(registry, FOLLOW_SESSION_OPTION), [FOLLOW_SESSION_OPTION]);
});

test("旧版的开关文件：新文件里没写开关才看它，看不懂就当开着", () => {
  const enabledWith = (legacy: string, values: Record<string, unknown> | null) => {
    const root = newRoot();
    fs.writeFileSync(path.join(root, "xh-suggest.json"), legacy);
    return readSchema(start({ root, values }).root).effective.enabled;
  };
  assert.deepEqual(enabledWith('{"enabled":false}', null), { value: false, source: "file" });
  assert.deepEqual(enabledWith('{"enabled":false}', { maxChars: 60 }), { value: false, source: "file" });
  assert.deepEqual(enabledWith('{"enabled":false}', { enabled: true }), { value: true, source: "file" });
  for (const broken of ["", "[]", "null", "{not json", '{"enabled":"false"}', '{"enabled":0}']) assert.deepEqual(enabledWith(broken, null), { value: true, source: "default" }, broken);
});

test("/suggest status 写出每一项的值和来源；off 停掉并删掉预测，on 恢复；其余设置保留", async () => {
  const s = start({ values: { maxChars: 77 }, deps: { now: () => 5000, env: { XH_SUGGEST_TIMEOUT_SECONDS: "15" } } });
  await s.command("status");
  for (const part of ["预测最长字数=77（用户设置）", "一轮结束后预测下一句=开启（默认）", "预测请求超时（秒）=15（环境变量）"]) assert.ok(s.statuses.xh_suggest.includes(part), s.statuses.xh_suggest);
  await s.finishTurn();
  assert.notEqual(s.saved(), null);

  await s.command("off");
  assert.equal(s.saved(), null);
  assert.deepEqual(readValues(s.root), { values: { delaySeconds: 0, maxChars: 77, enabled: false }, updatedAt: 5000 });
  assert.deepEqual(fs.readdirSync(path.dirname(valuesFile(s.root))).sort(), ["xh-suggest.json", "xh-suggest.schema.json"], "不留临时文件");
  assert.deepEqual(readSchema(s.root).effective.enabled, { value: false, source: "file" });
  assert.match(s.statuses.xh_suggest, /关闭/);
  await s.finishTurn();
  assert.equal(s.calls.length, 1);

  await s.command("on");
  assert.match(s.statuses.xh_suggest, /开启/);
  await s.finishTurn();
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.notifications, []);
});

test("/suggest 改开关：带 BOM 的设置文件照常改；写坏的不动，并说一声", async () => {
  const s = start({ deps: { now: () => 5000 } });
  fs.writeFileSync(valuesFile(s.root), "\ufeff" + JSON.stringify({ values: { maxChars: 33 }, note: "keep" }));
  await s.command("off");
  assert.deepEqual(readValues(s.root), { values: { maxChars: 33, enabled: false }, note: "keep", updatedAt: 5000 });
  fs.writeFileSync(valuesFile(s.root), '{"values": {"maxChars": 33,');
  await s.command("on");
  assert.equal(fs.readFileSync(valuesFile(s.root), "utf8"), '{"values": {"maxChars": 33,');
  assert.match(s.notifications.join(), /没有改动/);
});

test("每轮开始和结束都看一眼设置文件：没变不重写，变了马上用新的", async () => {
  let now = 1000;
  const s = start({ values: null, deps: { now: () => now } });
  const writtenAfter = async (name: string) => {
    now += 1;
    await s.emit(name);
    return readSchema(s.root).writtenAt;
  };
  assert.equal(await writtenAfter("before_agent_start"), 1000);
  writeValues(s.root, { enabled: false });
  assert.equal(await writtenAfter("before_agent_start"), 1002);
  assert.match(s.statuses.xh_suggest, /关闭/);
  assert.equal(await writtenAfter("before_agent_start"), 1002);
  await s.finishTurn();
  assert.equal(s.calls.length, 0);
  writeValues(s.root, { enabled: true, delaySeconds: 0 });
  await s.settle();
  assert.equal(s.calls.length, 1);
});
