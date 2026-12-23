// starter-slice1/extensions/xh-suggest/suggestionText.ts
// What the model is asked, and which of its answers are good enough to show.

export const MAX_SUGGESTION_CHARS = 50;

/** Short standalone system prompt for the specified-model mode (never the main session's prompt). */
export const XH_SUGGEST_SHORT_SYSTEM_PROMPT = [
  "You are a lightweight next-message predictor.",
  "Read the recent conversation and predict the user's most likely next message, in the user's own voice and language.",
  "Tool results, when present, are shortened plain-text notes.",
  "Reply with only that single sentence, with no quotes and no explanation, or NONE if you are not confident.",
].join(" ");

export const NEXT_PROMPT_INSTRUCTION = [
  "You are predicting the user's most likely next message after the conversation above.",
  "Write it standing in the user's shoes, from the user's perspective, in the same language the user has been using with the assistant.",
  "It must be one single sentence, as short as possible, in the user's own voice (for example: \"提交\", \"按建议改\", \"先查再规划\"), never the assistant's voice (do not start with phrases like 好的/我来/当然/Sure/I'll).",
  "If you are not confident, output only NONE.",
  "Output only the predicted message text, with no quotes, no explanation and no extra lines.",
].join(" ");

// Assistant-tone openers are rejected (kept in one table; see filterSuggestion).
const ASSISTANT_TONE_PREFIXES: readonly string[] = [
  "好的",
  "好呀",
  "好啊",
  "好吧",
  "好滴",
  "好嘞",
  "我来",
  "我会",
  "我可以",
  "让我",
  "已为你",
  "已经为你",
  "以下是",
  "这是为您",
  "当然",
  "没问题",
  "Sure",
  "Certainly",
  "Of course",
  "I'll",
  "I’ll",
  "I will",
  "I can",
  "I'm",
  "I am",
  "Here's",
  "Here is",
  "Let me",
  "Done",
  "Okay",
  "OK",
  "Alright",
  "Happy to",
  "You can",
];

function stripWrappingQuotes(input: string): string {
  let text = input;
  const pairs: Array<[string, string]> = [
    ['"', '"'],
    ["'", "'"],
    ["`", "`"],
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
  ];
  let changed = true;
  while (changed && text.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (text.startsWith(open) && text.endsWith(close)) {
        text = text.slice(open.length, text.length - close.length).trim();
        changed = true;
        break;
      }
    }
  }
  return text;
}

function startsWithAssistantTone(text: string): boolean {
  const lower = text.toLowerCase();
  for (const prefix of ASSISTANT_TONE_PREFIXES) {
    // 中文等非字母开头的前缀直接按前缀匹配；英文前缀只按词边界匹配（主控验收修正：Surely / OKR 不应误杀）。
    if (!/^[A-Za-z]/.test(prefix)) {
      if (text.startsWith(prefix)) return true;
      continue;
    }
    if (lower.startsWith(prefix.toLowerCase()) && !/[a-z0-9]/.test(lower.charAt(prefix.length))) return true;
  }
  return false;
}

/**
 * Pure output filter (plan 2.1). Returns the trimmed suggestion text, or null when
 * it must be discarded: empty/NONE, multiline, over 50 characters, identical to the
 * user's previous message, or starting with an assistant-tone phrase.
 */
export function filterSuggestion(
  text: unknown,
  lastUserText?: string | null,
  maxChars: number = MAX_SUGGESTION_CHARS,
): string | null {
  if (typeof text !== "string") return null;
  let value = text.replace(/^\uFEFF/, "").trim();
  value = stripWrappingQuotes(value);
  if (value === "") return null;
  if (/^NONE[.。]?$/i.test(value)) return null;
  if (/[\r\n]/.test(value)) return null;
  const limit = typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : MAX_SUGGESTION_CHARS;
  if (Array.from(value).length > limit) return null;
  const previous = typeof lastUserText === "string" ? lastUserText.trim() : "";
  if (previous !== "" && value === previous) return null;
  if (startsWithAssistantTone(value)) return null;
  return value;
}
