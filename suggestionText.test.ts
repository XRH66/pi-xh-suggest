// 哪些预测能给用户看。运行：node --test suggestionText.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { filterSuggestion, MAX_SUGGESTION_CHARS } from "./suggestionText.ts";

test("像用户自己说的短句留下；包着的引号和首尾空白去掉，句末标点保留", () => {
  for (const text of ["提交", "按建议改", "提交。", "none of these work", "Surely this is wrong?"]) assert.equal(filterSuggestion(text, "把测试修好"), text);
  assert.equal(filterSuggestion('"提交"'), "提交");
  assert.equal(filterSuggestion("  “按建议改”  "), "按建议改");
});

test("没有预测、空的、多行、和上一句一样的丢掉", () => {
  for (const text of ["NONE", " None。", '"NONE"', "", "   ", "先看日志\n再改", "先看日志\r再改", undefined, null, 42, {}]) assert.equal(filterSuggestion(text as never, "上一句"), null, String(text));
  assert.equal(filterSuggestion("  继续修  ", "继续修 \n"), null);
});

test("助手口吻的丢掉", () => {
  for (const text of ["好的，我来处理", "我来改一下", "当然可以", "Sure, I can help", "I'll fix it", "I’ll check it", "Let me update the file"]) assert.equal(filterSuggestion(text), null, text);
});

test("长度按字数算，一个表情算一个字；正好到上限的留下", () => {
  const full = "👍" + "字".repeat(MAX_SUGGESTION_CHARS - 1);
  assert.equal(filterSuggestion(full), full);
  assert.equal(filterSuggestion(full + "字"), null);
  assert.equal(filterSuggestion("字".repeat(12), null, 12), "字".repeat(12));
  assert.equal(filterSuggestion("字".repeat(13), null, 12), null);
});
