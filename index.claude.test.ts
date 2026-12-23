// 主控反向用例（第五批丑）：执行方没见过的边界。运行：node --test index.claude.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isValidSessionId } from "./predictionStore.ts";
import { createSettingsState } from "./settingsState.ts";
import { filterSuggestion, MAX_SUGGESTION_CHARS } from "./suggestionText.ts";

test("过滤：长度按字符算，正好上限保留，多一个丢弃；emoji 算一个字", () => {
  assert.equal(filterSuggestion("字".repeat(MAX_SUGGESTION_CHARS)), "字".repeat(MAX_SUGGESTION_CHARS));
  assert.equal(filterSuggestion("字".repeat(MAX_SUGGESTION_CHARS + 1)), null);
  const withEmoji = "👍" + "字".repeat(MAX_SUGGESTION_CHARS - 1);
  assert.equal(filterSuggestion(withEmoji), withEmoji);
});

test("过滤：去掉包裹的引号和首尾空白；句末标点保留", () => {
  assert.equal(filterSuggestion("  “按建议改”  "), "按建议改");
  assert.equal(filterSuggestion("提交。"), "提交。");
});

test("过滤：NONE 的各种写法都丢弃，但含 none 的正常句子保留", () => {
  for (const v of ["NONE", "none", " None。", "\"NONE\""]) assert.equal(filterSuggestion(v), null, v);
  assert.equal(filterSuggestion("none of these work"), "none of these work");
});

test("过滤：与上一句只差首尾空白也算相同；单独的回车也算多行", () => {
  assert.equal(filterSuggestion("提交", "提交 \n"), null);
  assert.equal(filterSuggestion("先查\r再规划"), null);
});

test("过滤：英文助手口吻按词边界判断", () => {
  assert.equal(filterSuggestion("Sure, I'll do it"), null);
  assert.equal(filterSuggestion("Surely this is wrong?"), "Surely this is wrong?");
});

test("过滤：非字符串输入返回 null 不抛错", () => {
  for (const v of [undefined, null, 42, {}, []]) assert.equal(filterSuggestion(v as never), null);
});

test("会话 id：点号、空串、超长、中文、盘符都拒绝", () => {
  for (const v of ["a.b", "", "x".repeat(129), "会话", "C:", "a b", "..", "a/b", "a\\b"]) assert.equal(isValidSessionId(v), false, v);
  assert.equal(isValidSessionId("01a28eb1-8d43-7400-837c-0131458a2d26"), true);
});

test("旧版配置：enabled 不是布尔、文件为空、是数组，一律按开启", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xh-suggest-claude-"));
  try {
    const p = path.join(dir, "xh-suggest.json");
    const isEnabled = () => createSettingsState({ piAgentRoot: dir, env: {}, now: Date.now, log: () => {} }).values.enabled;
    for (const body of ['{"enabled":"false"}', "", "[]", "null", '{"enabled":0}']) {
      fs.writeFileSync(p, body);
      assert.equal(isEnabled(), true, body);
    }
    fs.writeFileSync(p, '{"enabled":false}');
    assert.equal(isEnabled(), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
