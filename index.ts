// starter-slice1/extensions/xh-suggest/index.ts
// Next-turn prompt suggestion extension for Pi 1.10+ (Win11 x64).
//
// - Captures the last main-conversation request (system prompt + complete messages) read-only.
// - At agent_settled, if the turn ended normally and nothing says the user/model is waiting,
//   sends one side request through ctx.modelRegistry.streamSimple reusing the captured prefix.
// - Filters the reply and writes it atomically to
//     <piAgentRoot>/xh-suggest/next/<sessionId>.json
//   (the old xh_next_prompt session entry is no longer used).
// - /suggest on|off persists <piAgentRoot>/xh-config/xh-suggest.json atomically (batch 7 user values file);
//   status shows each item's effective value and source. Legacy <piAgentRoot>/xh-suggest.json stays readable.
// - Batch 7: enabled/model/maxChars/delaySeconds/timeoutSeconds come from xhConfig.ts (xh-config convention).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  buildXhSuggestItems,
  buildXhSuggestSchema,
  getFileMtimeMs,
  modelOptionsFromRegistry,
  readRawXhUserValues,
  resolveXhSuggestConfig,
  writeJsonFileAtomic,
  writeXhSuggestSchemaAtomic,
  xhSuggestConfigPaths,
  type XhConfigEffectiveEntry,
  type XhConfigOption,
  type XhSuggestConfig,
  type XhSuggestSchema,
} from "./xhConfig.ts";

export const CONFIG_FILE_NAME = "xh-suggest.json";
export const PREDICTIONS_SUBDIR = "xh-suggest";
export const PREDICTIONS_NEXT_SUBDIR = "next";
export const SUGGESTION_TIMEOUT_MS = 8_000;
export const SUGGESTION_MAX_TOKENS = 60;
export const MAX_SUGGESTION_CHARS = 50;
export const STALE_PREDICTION_MS = 24 * 60 * 60 * 1000;
export const RECENT_HISTORY_TURNS = 6;
export const TOOL_RESULT_MAX_CHARS = 200;

/** Short standalone system prompt for the specified-model mode (never the main session's prompt). */
export const XH_SUGGEST_SHORT_SYSTEM_PROMPT = [
  "You are a lightweight next-message predictor.",
  "Read the recent conversation and predict the user's most likely next message, in the user's own voice and language.",
  "Tool results, when present, are shortened plain-text notes.",
  "Reply with only that single sentence, with no quotes and no explanation, or NONE if you are not confident.",
].join(" ");

// Keep in step with tools/ui-gateway.mjs next-prompt endpoint validation.
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const ASK_USER_ANSWERS_CUSTOM_TYPE = "pi-web.ask.answers";
const BACKGROUND_TERMINAL_CHANNEL = "pi-background-tasks:terminal:v1";
const TERMINAL_BG_STATUSES = new Set([
  "completed",
  "failed",
  "killed",
  "cancelled",
  "canceled",
  "exited",
  "finished",
]);

export const NEXT_PROMPT_INSTRUCTION = [
  "You are predicting the user's most likely next message after the conversation above.",
  "Write it standing in the user's shoes, from the user's perspective, in the same language the user has been using with the assistant.",
  "It must be one single sentence, as short as possible, in the user's own voice (for example: \"提交\", \"按建议改\", \"先查再规划\"), never the assistant's voice (do not start with phrases like 好的/我来/当然/Sure/I'll).",
  "If you are not confident, output only NONE.",
  "Output only the predicted message text, with no quotes, no explanation and no extra lines.",
].join(" ");

// Assistant-tone openers are rejected (kept in one table; see filterSuggestion).
export const ASSISTANT_TONE_PREFIXES: readonly string[] = [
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

type TimerHandle = any;

export interface SuggestDeps {
  /** Root that holds xh-suggest.json and xh-suggest/next/. Defaults to ~/.pi/agent. */
  piAgentRoot?: string;
  /** Optional explicit config path override (tests). */
  configPath?: string;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
  debugLog?: (message: string) => void;
  /** Environment source for xhConfig resolution (tests inject; defaults to process.env). */
  env?: Record<string, string | undefined>;
}

export interface CapturedRequest {
  systemPrompt: string;
  messages: any[];
  tools: any[];
}

interface ActiveRequest {
  controller: AbortController;
  timer: TimerHandle | null;
  delayTimer: TimerHandle | null;
  cancelled: boolean;
}

interface PredictionPayload {
  sessionId: string;
  text: string;
  forEntryId: string;
  lastUserEntryId: string | null;
  createdAt: number;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests / reuse)
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && typeof err.message === "string") return err.message;
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}

export function isValidSessionId(sessionId: unknown): sessionId is string {
  if (typeof sessionId !== "string") return false;
  if (!SESSION_ID_PATTERN.test(sessionId)) return false;
  if (sessionId.includes("..") || sessionId.includes("/") || sessionId.includes("\\")) return false;
  return true;
}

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
        const inner = text.slice(open.length, text.length - close.length).trim();
        text = inner;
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
    const lowerPrefix = prefix.toLowerCase();
    // 中文等非字母开头的前缀直接按前缀匹配；英文前缀只按词边界匹配（主控验收修正：Surely / OKR 不应误杀）。
    if (!/^[A-Za-z]/.test(prefix)) {
      if (text.startsWith(prefix)) return true;
      continue;
    }
    {
      if (lower.startsWith(lowerPrefix)) {
        const next = lower.charAt(lowerPrefix.length);
        // English openers are matched at a word boundary where possible.
        if (next === "" || !/[a-z0-9]/.test(next)) return true;
      }
    }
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

export function readEnabledConfig(configPath: string): boolean {
  try {
    if (!fs.existsSync(configPath)) return true;
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.enabled === "boolean") return parsed.enabled;
    return true;
  } catch {
    return true;
  }
}

function truncateChars(text: string, maxChars: number): string {
  const chars = Array.from(text);
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : text;
}

/**
 * Recent conversation history for the specified-model mode: only the last N user turns
 * (a turn starts at a user message and includes its following assistant/toolResult messages),
 * user/assistant text only, tool results truncated to 200 characters, normalised to
 * provider-friendly user/assistant messages (no tools, no main system prompt, no prefix reuse).
 */
export function buildRecentHistoryMessages(branch: any[], limit: number = RECENT_HISTORY_TURNS): any[] {
  if (!Array.isArray(branch)) return [];
  const turns: any[][] = [];
  let current: any[] | null = null;
  for (const entry of branch) {
    if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
    const message = entry.message;
    if (message.role === "user") {
      current = [message];
      turns.push(current);
    } else if (message.role === "assistant" || message.role === "toolResult") {
      if (current !== null) current.push(message);
    }
  }
  const maxTurns = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : RECENT_HISTORY_TURNS;
  const recent = turns.slice(-maxTurns);
  const out: any[] = [];
  for (const turn of recent) {
    for (const message of turn) {
      const timestamp = typeof message.timestamp === "number" ? message.timestamp : 0;
      if (message.role === "user" || message.role === "assistant") {
        const text = messageText(message).trim();
        if (text === "") continue;
        out.push({ role: message.role, content: [{ type: "text", text }], timestamp });
      } else if (message.role === "toolResult") {
        const rawText = messageText(message).trim();
        if (rawText === "") continue;
        const truncated = truncateChars(rawText, TOOL_RESULT_MAX_CHARS);
        out.push({
          role: "user",
          content: [{ type: "text", text: truncated }],
          timestamp,
        });
      }
    }
  }
  return out;
}

function splitModelRef(ref: string): { provider: string; modelId: string } | null {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return null;
  return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

// ---------------------------------------------------------------------------
// Main-request capture: Pi AgentMessage[] -> LLM messages, system prompt and tools
// (mirrors convertToLlm in pi-coding-agent dist/core/messages.js without a runtime import)
// ---------------------------------------------------------------------------

const COMPACTION_SUMMARY_PREFIX = "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
const BRANCH_SUMMARY_PREFIX = "The following is a summary of the conversation you came back from:\n\n<summary>\n";
const BRANCH_SUMMARY_SUFFIX = "\n</summary>";

function bashTruncationNote(msg: any): string {
  if (msg.fullOutputPath) return "Output truncated. Full output: " + String(msg.fullOutputPath);
  if (msg.fullOutputError) return "Output truncated. Could not save the full output: " + String(msg.fullOutputError);
  return "Output truncated";
}

function bashExecutionToText(msg: any): string {
  let text = "Ran `" + String(msg.command) + "`\n";
  if (msg.output) text += "```\n" + String(msg.output) + "\n```";
  else text += "(no output)";
  if (msg.cancelled) text += "\n\n(command cancelled)";
  else if (msg.exitCode !== null && msg.exitCode !== undefined && msg.exitCode !== 0) {
    text += "\n\nCommand exited with code " + String(msg.exitCode);
  }
  if (msg.truncated) text += "\n\n[" + bashTruncationNote(msg) + "]";
  return text;
}

function contentText(content: unknown, separator = "\n"): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join(separator);
}

export function renderSystemMessageText(message: any): string {
  const parts: string[] = [];
  const content = contentText(message?.content);
  if (content.length > 0) parts.push(content);
  if (isRecord(message?.sections)) {
    for (const value of Object.values(message.sections)) {
      if (typeof value === "string" && value.length > 0) parts.push(value);
    }
  }
  return parts.filter((part) => part.length > 0).join("\n\n");
}

function convertAgentMessageToLlm(message: any): any | undefined {
  if (!isRecord(message)) return undefined;
  switch (message.role) {
    case "system":
    case "user":
    case "assistant":
    case "toolResult":
      return message;
    case "custom": {
      const content =
        typeof message.content === "string"
          ? [{ type: "text", text: message.content }]
          : Array.isArray(message.content)
            ? message.content
            : [];
      return {
        role: "user",
        content,
        timestamp: typeof message.timestamp === "number" ? message.timestamp : 0,
      };
    }
    case "bashExecution": {
      if (message.excludeFromContext) return undefined;
      return {
        role: "user",
        content: [{ type: "text", text: bashExecutionToText(message) }],
        timestamp: typeof message.timestamp === "number" ? message.timestamp : 0,
      };
    }
    case "branchSummary":
      return {
        role: "user",
        content: [{ type: "text", text: BRANCH_SUMMARY_PREFIX + String(message.summary ?? "") + BRANCH_SUMMARY_SUFFIX }],
        timestamp: typeof message.timestamp === "number" ? message.timestamp : 0,
      };
    case "compactionSummary":
      return {
        role: "user",
        content: [{ type: "text", text: COMPACTION_SUMMARY_PREFIX + String(message.summary ?? "") + COMPACTION_SUMMARY_SUFFIX }],
        timestamp: typeof message.timestamp === "number" ? message.timestamp : 0,
      };
    default:
      return undefined;
  }
}

function collectEffectiveTools(messages: any[]): any[] {
  const byName = new Map<string, any>();
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "system") continue;
    if (Array.isArray(message.toolsRemoved)) {
      for (const tool of message.toolsRemoved) {
        const name = isRecord(tool) && typeof tool.name === "string" ? tool.name : "";
        if (name !== "") byName.delete(name);
      }
    }
    if (Array.isArray(message.toolsAdded)) {
      for (const tool of message.toolsAdded) {
        if (isRecord(tool) && typeof tool.name === "string" && tool.name !== "") byName.set(tool.name, tool);
      }
    }
  }
  return [...byName.values()];
}

// pi-deepseek-cache reorders the top-level wire tools by tool name code point.
// Sorting the captured declarations the same way keeps the side request's tool
// prefix byte-identical, so DeepSeek prefix caching can hit on the whole prompt.
function sortToolsForPrefix(tools: any[]): any[] {
  return [...tools].sort((a, b) => {
    const an = isRecord(a) && typeof a.name === "string" ? a.name : "";
    const bn = isRecord(b) && typeof b.name === "string" ? b.name : "";
    return an < bn ? -1 : an > bn ? 1 : 0;
  });
}

export function buildCaptureFromFullTranscript(raw: unknown): CapturedRequest | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const first = raw[0];
  let systemPrompt = "";
  let rest = raw;
  let tools: any[] = [];
  if (isRecord(first) && first.role === "system") {
    systemPrompt = renderSystemMessageText(first);
    tools = sortToolsForPrefix(collectEffectiveTools(raw as any[]));
    rest = raw.slice(1);
  }
  const messages: any[] = [];
  for (const rawMessage of rest) {
    if (!isRecord(rawMessage)) continue;
    if (rawMessage.role === "system") {
      // Later system updates stay in place for their text/sections, but tool
      // declarations move to the leading tools list so getCurrentTools replay is identical.
      if (isRecord(first) && first.role === "system") {
        const clone: any = { ...rawMessage };
        delete clone.toolsAdded;
        delete clone.toolsRemoved;
        messages.push(clone);
      } else {
        messages.push(rawMessage);
      }
      continue;
    }
    const converted = convertAgentMessageToLlm(rawMessage);
    if (converted !== undefined) messages.push(converted);
  }
  return { systemPrompt, messages, tools };
}

function collectToolsFromPi(pi: ExtensionAPI): any[] {
  try {
    const anyPi = pi as any;
    if (typeof anyPi.getActiveTools !== "function" || typeof anyPi.getAllTools !== "function") return [];
    const activeNames = anyPi.getActiveTools();
    const allTools = anyPi.getAllTools();
    if (!Array.isArray(activeNames) || !Array.isArray(allTools)) return [];
    const byName = new Map<string, any>();
    for (const tool of allTools) {
      if (isRecord(tool) && typeof tool.name === "string") byName.set(tool.name, tool);
    }
    const result: any[] = [];
    for (const name of activeNames) {
      const tool = byName.get(name);
      if (!tool) continue;
      const declaration: any = {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      };
      if (tool.constrainedSampling !== undefined) declaration.constrainedSampling = tool.constrainedSampling;
      result.push(declaration);
    }
    return result;
  } catch {
    return [];
  }
}

export function buildCaptureFromContextEvent(
  event: any,
  ctx: ExtensionContext | undefined,
  pi: ExtensionAPI,
  previousSystemPrompt?: string,
): CapturedRequest | null {
  if (!isRecord(event) || !Array.isArray(event.messages)) return null;
  let systemPrompt = "";
  try {
    const current = (ctx as any)?.getSystemPrompt?.();
    if (typeof current === "string") systemPrompt = current;
  } catch {
    systemPrompt = "";
  }
  if (systemPrompt === "" && typeof previousSystemPrompt === "string") systemPrompt = previousSystemPrompt;
  const messages: any[] = [];
  for (const rawMessage of event.messages) {
    if (!isRecord(rawMessage)) continue;
    if (rawMessage.role === "system") continue;
    const converted = convertAgentMessageToLlm(rawMessage);
    if (converted !== undefined) messages.push(converted);
  }
  const tools = sortToolsForPrefix(collectToolsFromPi(pi));
  return { systemPrompt, messages, tools };
}

// ---------------------------------------------------------------------------
// Session branch analysis (generation conditions)
// ---------------------------------------------------------------------------

function getBranch(ctx: ExtensionContext | undefined): any[] | null {
  try {
    const branch = (ctx as any)?.sessionManager?.getBranch?.();
    return Array.isArray(branch) ? branch : null;
  } catch {
    return null;
  }
}

function rawSessionIdOf(ctx: ExtensionContext | undefined): string | null {
  try {
    const value = (ctx as any)?.sessionManager?.getSessionId?.();
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

function sessionKeyOf(ctx: ExtensionContext | undefined): string {
  return rawSessionIdOf(ctx) ?? "__default__";
}

function findLastAssistantEntry(branch: any[]): { entry: any; message: any } | null {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (isRecord(entry) && entry.type === "message" && isRecord(entry.message) && entry.message.role === "assistant") {
      return { entry, message: entry.message };
    }
  }
  return null;
}

function findLastUserEntry(branch: any[]): { entry: any; message: any } | null {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (isRecord(entry) && entry.type === "message" && isRecord(entry.message) && entry.message.role === "user") {
      return { entry, message: entry.message };
    }
  }
  return null;
}

function messageText(message: any): string {
  if (!isRecord(message)) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((block: any) => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("\n");
}

function isInterventionToolResult(message: any): boolean {
  if (!isRecord(message) || message.role !== "toolResult" || message.isError === true) return false;
  if (!isRecord(message.details)) return false;
  if (message.details.interventionRequired === true) return true;
  if (message.toolName === "ask_user" && isRecord(message.details.ask)) return true;
  return false;
}

/**
 * Pending ask_user (or any interventionRequired tool result): the latest
 * conversation-moving message is that tool result. Passive custom entries are
 * skipped; a delivered pi-web.ask.answers custom message or any later
 * user/assistant/toolResult message closes the question.
 */
export function hasPendingAskUser(branch: any[]): boolean {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (!isRecord(entry)) continue;
    if (entry.type === "custom") continue;
    if (entry.type === "custom_message") {
      if (entry.customType === ASK_USER_ANSWERS_CUSTOM_TYPE) return false;
      continue;
    }
    if (entry.type === "compaction" || entry.type === "branch_summary") return false;
    if (entry.type !== "message" || !isRecord(entry.message)) continue;
    const message = entry.message;
    const role = message.role;
    if (role === "custom") {
      if (message.customType === ASK_USER_ANSWERS_CUSTOM_TYPE) return false;
      continue;
    }
    if (role === "user" || role === "assistant" || role === "toolResult") {
      return role === "toolResult" && isInterventionToolResult(message);
    }
    if (role === "bashExecution" || role === "branchSummary" || role === "compactionSummary") return false;
  }
  return false;
}

function isGateEntry(entry: any): boolean {
  if (!isRecord(entry)) return false;
  if (entry.type === "custom_message" && entry.customType === "orch_settle_gate") return true;
  if (
    entry.type === "message" &&
    isRecord(entry.message) &&
    entry.message.role === "custom" &&
    entry.message.customType === "orch_settle_gate"
  ) {
    return true;
  }
  return false;
}

/**
 * Orchestrator settle gate state from the branch tail:
 * - the latest orch_settle_gate rejection before any orch_task_state reset => rejecting;
 * - orch_task_state.settleRetries > 0 => still in the rejection loop;
 * - unknown state / malformed state entry => conservative true;
 * - otherwise (latest state reset to 0, or a new user turn / compaction boundary) => false.
 */
export function isGateRejecting(branch: any[]): boolean {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (!isRecord(entry)) continue;
    if (isGateEntry(entry)) return true;
    if (entry.type === "custom" && entry.customType === "orch_task_state") {
      const data = entry.data;
      if (isRecord(data) && typeof data.settleRetries === "number" && Number.isFinite(data.settleRetries)) {
        return data.settleRetries > 0;
      }
      return true;
    }
    if (entry.type === "message" && isRecord(entry.message) && entry.message.role === "user") return false;
    if (entry.type === "compaction") return false;
  }
  return false;
}

function normalizeBgStatus(status: unknown): "running" | "terminal" | "unknown" {
  if (typeof status !== "string") return "unknown";
  const value = status.trim().toLowerCase();
  if (value === "running") return "running";
  if (TERMINAL_BG_STATUSES.has(value)) return "terminal";
  return "unknown";
}

function bgSnapshotId(snapshot: unknown): string {
  if (!isRecord(snapshot)) return "";
  for (const key of ["id", "taskId"]) {
    if (typeof snapshot[key] === "string" && snapshot[key] !== "") return snapshot[key];
  }
  return "";
}

function notificationTaskId(entry: any): string {
  const details = entry?.details ?? entry?.message?.details;
  if (isRecord(details)) {
    const direct = bgSnapshotId(details);
    if (direct !== "") return direct;
    if (isRecord(details.task)) {
      const nested = bgSnapshotId(details.task);
      if (nested !== "") return nested;
    }
    if (Array.isArray(details.tasks)) {
      const first = details.tasks.map(bgSnapshotId).find((id: string) => id !== "");
      if (first) return first;
    }
  }
  const content = typeof entry?.content === "string" ? entry.content : entry?.message?.content;
  if (typeof content === "string") {
    const match = /<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(content);
    if (match && match[1]) return match[1].trim();
  }
  return "";
}

function applyBgSnapshot(
  snapshot: unknown,
  state: { running: Set<string>; ended: Set<string>; uncertain: boolean },
  terminalTaskIds: ReadonlySet<string> | undefined,
): void {
  if (!isRecord(snapshot)) {
    state.uncertain = true;
    return;
  }
  const id = bgSnapshotId(snapshot);
  if (id === "") {
    state.uncertain = true;
    return;
  }
  if (terminalTaskIds && terminalTaskIds.has(id)) {
    state.running.delete(id);
    state.ended.add(id);
    return;
  }
  const status = normalizeBgStatus(snapshot.status);
  if (status === "running") state.running.add(id);
  else if (status === "terminal") {
    state.running.delete(id);
    state.ended.add(id);
  }
  else state.uncertain = true;
}

function clearWakeTasks(entry: any, state: { running: Set<string>; ended: Set<string> }, terminalTaskIds?: ReadonlySet<string>): void {
  const details = entry?.details ?? entry?.message?.details;
  if (!isRecord(details) || !Array.isArray(details.tasks)) return;
  for (const task of details.tasks) {
    const id = bgSnapshotId(task);
    if (id === "") continue;
    const status = normalizeBgStatus((task as any)?.status);
    if (status === "terminal" || (terminalTaskIds && terminalTaskIds.has(id))) {
      state.running.delete(id);
      state.ended.add(id);
    }
  }
}

/**
 * Running background tasks for this session, reconstructed from session entries
 * (bg_run/bg_status/bg_kill results, background-task-notification/xh_bg_wake
 * messages, orch_task_state.activeBgTaskIds) plus live terminal events.
 * Anything malformed or with an unknown status is reported as uncertain and blocks generation.
 */
export function analyzeBackgroundWork(
  branch: any[],
  terminalTaskIds?: ReadonlySet<string>,
): { running: boolean; uncertain: boolean } {
  const state = { running: new Set<string>(), ended: new Set<string>(), uncertain: false };
  let latestOrchActive: string[] = [];
  for (const entry of branch) {
    if (!isRecord(entry)) continue;
    if (entry.type === "custom" && entry.customType === "orch_task_state" && isRecord(entry.data)) {
      if (Array.isArray(entry.data.activeBgTaskIds)) {
        latestOrchActive = entry.data.activeBgTaskIds.filter((id: unknown): id is string => typeof id === "string" && id !== "");
      }
      continue;
    }
    if (entry.type === "custom_message") {
      if (entry.customType === "background-task-notification") {
        const id = notificationTaskId(entry);
        if (id !== "") {
          state.running.delete(id);
          state.ended.add(id);
        }
        else state.uncertain = true;
      } else if (entry.customType === "xh_bg_wake") {
        clearWakeTasks(entry, state, terminalTaskIds);
      }
      continue;
    }
    if (entry.type !== "message" || !isRecord(entry.message)) continue;
    const message = entry.message;
    if (message.role === "custom") {
      if (message.customType === "background-task-notification") {
        const id = notificationTaskId(message);
        if (id !== "") {
          state.running.delete(id);
          state.ended.add(id);
        }
        else state.uncertain = true;
      } else if (message.customType === "xh_bg_wake") {
        clearWakeTasks(message, state, terminalTaskIds);
      }
      continue;
    }
    if (message.role !== "toolResult") continue;
    const toolName = typeof message.toolName === "string" ? message.toolName : "";
    if (!toolName.startsWith("bg_")) continue;
    if (message.isError === true) continue;
    const details = message.details;
    if (toolName === "bg_run" || toolName.startsWith("bg_run")) {
      if (isRecord(details) && details.task !== undefined) applyBgSnapshot(details.task, state, terminalTaskIds);
      else if (isRecord(details) && typeof details.id === "string" && typeof details.status === "string") {
        applyBgSnapshot(details, state, terminalTaskIds);
      } else state.uncertain = true;
    } else if (toolName === "bg_status") {
      if (isRecord(details) && Array.isArray(details.tasks)) {
        for (const snapshot of details.tasks) applyBgSnapshot(snapshot, state, terminalTaskIds);
      } else state.uncertain = true;
    } else if (toolName === "bg_kill") {
      if (isRecord(details) && details.task !== undefined) applyBgSnapshot(details.task, state, terminalTaskIds);
      else if (isRecord(details) && typeof details.id === "string") applyBgSnapshot(details, state, terminalTaskIds);
      else state.uncertain = true;
    } else if (isRecord(details) && details.task !== undefined) {
      applyBgSnapshot(details.task, state, terminalTaskIds);
    } else if (isRecord(details) && Array.isArray(details.tasks)) {
      for (const snapshot of details.tasks) applyBgSnapshot(snapshot, state, terminalTaskIds);
    }
  }
  if (terminalTaskIds) {
    for (const id of terminalTaskIds) {
      state.running.delete(id);
      state.ended.add(id);
    }
  }
  for (const id of latestOrchActive) {
    if (terminalTaskIds && terminalTaskIds.has(id)) continue;
    if (state.ended.has(id)) continue;
    state.running.add(id);
  }
  return { running: state.running.size > 0, uncertain: state.uncertain };
}

// ---------------------------------------------------------------------------
// Extension core (exported for tests with injectable root, clock, timers)
// ---------------------------------------------------------------------------

function unrefTimer(timer: TimerHandle): void {
  if (timer && typeof timer === "object" && typeof timer.unref === "function") {
    try {
      timer.unref();
    } catch {
      // Ignore injected timer handles without a usable unref.
    }
  }
}

export function createXhSuggest(pi: ExtensionAPI, deps: SuggestDeps = {}): void {
  const isNodeTestRunner = typeof process.env.NODE_TEST_CONTEXT === "string" && process.env.NODE_TEST_CONTEXT !== "";
  const piAgentRoot =
    deps.piAgentRoot ??
    (isNodeTestRunner
      ? path.join(os.tmpdir(), "xh-suggest-node-test-" + process.pid + "-" + Date.now())
      : path.join(os.homedir(), ".pi", "agent"));
  const configPath = deps.configPath ?? path.join(piAgentRoot, CONFIG_FILE_NAME);
  const configPaths = xhSuggestConfigPaths(piAgentRoot, configPath);
  const predictionsDir = path.join(piAgentRoot, PREDICTIONS_SUBDIR, PREDICTIONS_NEXT_SUBDIR);
  const now = deps.now ?? (() => Date.now());
  const scheduleTimeout = deps.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const cancelTimeout = deps.clearTimeout ?? ((handle: TimerHandle) => globalThis.clearTimeout(handle));
  const debugLog = deps.debugLog ?? ((message: string) => { try { console.debug(message); } catch {} });
  const env = deps.env ?? process.env;

  const SOURCE_LABELS: Record<string, string> = { file: "用户设置", env: "环境变量", default: "默认" };
  let currentConfig: XhSuggestConfig = {
    values: { enabled: true, model: "", maxChars: MAX_SUGGESTION_CHARS, delaySeconds: 2, timeoutSeconds: SUGGESTION_TIMEOUT_MS / 1000 },
    effective: {} as XhSuggestConfig["effective"],
    userValues: {},
    mtimeMs: null,
  };
  let lastConfigMtime: number | null = null;
  let lastCtx: ExtensionContext | undefined;
  let shuttingDown = false;
  let tmpCounter = 0;
  const captures = new Map<string, CapturedRequest>();
  const lastSystemPrompts = new Map<string, string>();
  const active = new Map<string, ActiveRequest>();
  const terminalTaskIds = new Set<string>();

  function log(message: string): void {
    try {
      debugLog(message);
    } catch {
      // Logging must never escape into Pi's event bus.
    }
  }

  function rememberCtx(ctx: ExtensionContext | undefined): void {
    if (ctx !== undefined && ctx !== null) lastCtx = ctx;
  }

  function configModelOptions(ctx?: ExtensionContext): XhConfigOption[] {
    try {
      const registry = ((ctx ?? lastCtx) as any)?.modelRegistry;
      return modelOptionsFromRegistry(registry);
    } catch {
      return modelOptionsFromRegistry(null);
    }
  }

  function writeSchema(ctx?: ExtensionContext): void {
    try {
      const schema: XhSuggestSchema = buildXhSuggestSchema(currentConfig, configModelOptions(ctx), now());
      writeXhSuggestSchemaAtomic(configPaths.schemaPath, schema, log);
    } catch (err) {
      log("[xh-suggest] failed to write schema: " + errorMessage(err));
    }
  }

  function loadConfig(ctx?: ExtensionContext): void {
    rememberCtx(ctx);
    currentConfig = resolveXhSuggestConfig({
      piAgentRoot,
      legacyConfigPath: configPath,
      modelOptions: configModelOptions(ctx),
      env,
      log,
    });
    lastConfigMtime = currentConfig.mtimeMs;
    writeSchema(ctx);
  }

  /** Re-read the user values file only when its mtime changed (turn start / turn end / status). */
  function refreshConfig(ctx?: ExtensionContext): boolean {
    rememberCtx(ctx);
    const mtime = getFileMtimeMs(configPaths.valuesPath);
    if (mtime === lastConfigMtime) return false;
    loadConfig(ctx);
    updateStatus(ctx);
    return true;
  }

  function describeEffective(): string {
    const items = buildXhSuggestItems(configModelOptions());
    const parts: string[] = [];
    for (const item of items) {
      const entry = (currentConfig.effective as Record<string, XhConfigEffectiveEntry>)[item.key];
      if (!entry) continue;
      let display: string;
      if (item.type === "boolean") display = entry.value === true ? "开启" : "关闭";
      else if (item.type === "model") display = entry.value === "" ? "跟随当前会话" : String(entry.value);
      else display = String(entry.value);
      parts.push(item.label + "=" + display + "（" + (SOURCE_LABELS[entry.source] ?? entry.source) + "）");
    }
    return parts.join("；");
  }

  function updateStatus(ctx: ExtensionContext | undefined, detailed = false): void {
    try {
      const head = currentConfig.values.enabled ? "下一句预测: 开启" : "下一句预测: 关闭";
      (ctx as any)?.ui?.setStatus?.("xh_suggest", detailed ? head + " · " + describeEffective() : head);
    } catch {
      // UI is optional (headless / tests).
    }
  }

  function writeEnabledConfigAtomic(nextEnabled: boolean): void {
    const existing = readRawXhUserValues(configPaths.valuesPath);
    const nextValues = { ...existing, enabled: nextEnabled };
    writeJsonFileAtomic(configPaths.valuesPath, { values: nextValues, updatedAt: now() }, log, "xh-suggest");
  }

  // Load at extension load time and write the schema (model options only follow-session until a ctx arrives).
  loadConfig(undefined);

  function predictionPath(sessionId: string): string | null {
    if (!isValidSessionId(sessionId)) return null;
    return path.join(predictionsDir, sessionId + ".json");
  }

  function deletePredictionFile(sessionId: string | null): void {
    if (typeof sessionId !== "string") return;
    const target = predictionPath(sessionId);
    if (target === null) return;
    try {
      fs.unlinkSync(target);
    } catch (err: any) {
      if (err && err.code === "ENOENT") return;
      log("[xh-suggest] failed to delete prediction: " + errorMessage(err));
    }
  }

  function writePredictionAtomic(sessionId: string, payload: PredictionPayload): boolean {
    const target = predictionPath(sessionId);
    if (target === null) return false;
    const tmp = path.join(predictionsDir, sessionId + ".json." + process.pid + "." + ++tmpCounter + ".tmp");
    try {
      fs.mkdirSync(predictionsDir, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(payload), "utf8");
      fs.renameSync(tmp, target);
      return true;
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Best-effort cleanup of the temp file.
      }
      log("[xh-suggest] failed to write prediction: " + errorMessage(err));
      return false;
    }
  }

  function cleanupOldPredictions(): void {
    let entries: any[];
    try {
      entries = fs.readdirSync(predictionsDir, { withFileTypes: true });
    } catch {
      return;
    }
    const current = now();
    for (const dirent of entries) {
      try {
        const full = path.join(predictionsDir, dirent.name);
        const stat = fs.lstatSync(full);
        if (!stat.isFile()) continue;
        if (current - stat.mtimeMs > STALE_PREDICTION_MS) {
          try {
            fs.unlinkSync(full);
          } catch {
            // Ignore per-file cleanup failures.
          }
        }
      } catch {
        // Ignore entries that vanished or cannot be stat'ed.
      }
    }
  }

  function abortActive(key: string): void {
    const record = active.get(key);
    if (!record) return;
    active.delete(key);
    record.cancelled = true;
    if (record.delayTimer !== null) {
      try {
        cancelTimeout(record.delayTimer);
      } catch {
        // Ignore injected timer handles that fail to clear.
      }
      record.delayTimer = null;
    }
    if (record.timer !== null) {
      try {
        cancelTimeout(record.timer);
      } catch {
        // Ignore injected timer handles that fail to clear.
      }
      record.timer = null;
    }
    try {
      record.controller.abort(new Error("xh-suggest invalidated"));
    } catch {
      try {
        record.controller.abort();
      } catch {
        // Ignore abort failures.
      }
    }
  }

  function abortAll(): void {
    for (const key of [...active.keys()]) abortActive(key);
  }

  function recordUsage(message: any, model: any): void {
    try {
      if (!isRecord(message) || !isRecord(message.usage)) return;
      const provider =
        typeof message.provider === "string" && message.provider !== ""
          ? message.provider
          : typeof model?.provider === "string"
            ? model.provider
            : "";
      const modelId =
        typeof message.model === "string" && message.model !== ""
          ? message.model
          : typeof model?.id === "string"
            ? model.id
            : "";
      const appendUsage = (pi as any).appendUsage;
      if (typeof appendUsage !== "function") return;
      appendUsage.call(pi, {
        kind: "xh-suggest",
        provider,
        model: modelId,
        usage: message.usage,
        note: "next-prompt suggestion",
      });
    } catch (err) {
      log("[xh-suggest] failed to record usage: " + errorMessage(err));
    }
  }

  async function consumeStream(stream: any, signal: AbortSignal): Promise<{ text: string; message: any }> {
    let streamedText = "";
    let finalMessage: any;
    if (stream === null || stream === undefined || typeof stream[Symbol.asyncIterator] !== "function") {
      throw new Error("suggestion provider returned no stream");
    }
    for await (const event of stream) {
      if (!isRecord(event)) continue;
      if (event.type === "text_delta" && typeof event.delta === "string") {
        streamedText += event.delta;
      } else if (event.type === "done" && isRecord(event.message)) {
        finalMessage = event.message;
      } else if (event.type === "error") {
        const error = isRecord(event.error) ? event.error : {};
        const message =
          typeof error.errorMessage === "string" && error.errorMessage !== ""
            ? error.errorMessage
            : typeof event.error === "string"
              ? event.error
              : "suggestion provider failed";
        throw new Error(message);
      }
      if (signal.aborted) throw abortReason(signal);
    }
    if (signal.aborted) throw abortReason(signal);
    let text = streamedText;
    if (finalMessage !== undefined) {
      if (Array.isArray(finalMessage.content)) {
        text = finalMessage.content
          .filter((part: any) => isRecord(part) && part.type === "text" && typeof part.text === "string")
          .map((part: any) => part.text)
          .join("");
      } else if (typeof finalMessage.content === "string") {
        text = finalMessage.content;
      }
    }
    return { text, message: finalMessage };
  }

  function abortReason(signal: AbortSignal): Error {
    const reason = signal.reason;
    return reason instanceof Error ? reason : new Error("xh-suggest cancelled");
  }

  async function runSuggestion(args: {
    key: string;
    sessionId: string;
    mode: "follow" | "specified";
    capture: CapturedRequest | null;
    recentMessages?: any[];
    ctx: ExtensionContext;
    model: any;
    registry: any;
    forEntryId: string;
    lastUserEntryId: string | null;
    lastUserText: string;
    maxChars: number;
    timeoutMs: number;
    delayMs: number;
  }): Promise<void> {
    const {
      key,
      sessionId,
      mode,
      capture,
      recentMessages,
      ctx,
      model,
      registry,
      forEntryId,
      lastUserEntryId,
      lastUserText,
      maxChars,
      timeoutMs,
      delayMs,
    } = args;
    const controller = new AbortController();
    const record: ActiveRequest = { controller, timer: null, delayTimer: null, cancelled: false };
    active.set(key, record);

    let rejectAbort: ((error: Error) => void) | null = null;
    const onAbort = () => {
      if (rejectAbort) rejectAbort(abortReason(controller.signal));
    };
    const abortedPromise = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
      controller.signal.addEventListener("abort", onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });

    try {
      if (delayMs > 0) {
        await Promise.race([
          abortedPromise,
          new Promise<void>((resolveDelay) => {
            const delayTimer = scheduleTimeout(() => {
              record.delayTimer = null;
              resolveDelay();
            }, delayMs);
            unrefTimer(delayTimer);
            record.delayTimer = delayTimer;
          }),
        ]);
        controller.signal.throwIfAborted();
        if (record.cancelled || active.get(key) !== record) return;
      }

      const timer = scheduleTimeout(() => {
        if (!controller.signal.aborted) controller.abort(new Error("xh-suggest timed out"));
      }, timeoutMs);
      unrefTimer(timer);
      record.timer = timer;

      const instructionMessage = {
        role: "user",
        content: NEXT_PROMPT_INSTRUCTION,
        timestamp: now(),
      };
      let sideContext: Record<string, unknown>;
      if (mode === "specified") {
        sideContext = {
          systemPrompt: XH_SUGGEST_SHORT_SYSTEM_PROMPT,
          messages: [...(recentMessages ?? []), instructionMessage],
        };
      } else {
        const captured = capture as CapturedRequest;
        sideContext = {
          systemPrompt: captured.systemPrompt,
          messages: [...captured.messages, instructionMessage],
        };
        const tools = Array.isArray(captured.tools) ? captured.tools : [];
        if (tools.length > 0) sideContext.tools = tools;
      }

      const options: Record<string, unknown> = {
        maxTokens: SUGGESTION_MAX_TOKENS,
        reasoning: "off",
        cacheRetention: "none",
        disableContinuation: true,
        signal: controller.signal,
      };
      if (mode === "follow" && sessionId !== "") options.sessionId = sessionId;

      controller.signal.throwIfAborted();
      const stream = registry.streamSimple(model, sideContext, options);
      const result = await Promise.race([abortedPromise, consumeStream(stream, controller.signal)]);
      if (record.cancelled || controller.signal.aborted || active.get(key) !== record) return;

      recordUsage(result.message, model);

      const suggestion = filterSuggestion(result.text, lastUserText, maxChars);
      if (suggestion === null) return;

      if (record.cancelled || controller.signal.aborted || active.get(key) !== record) return;
      if (!isValidSessionId(sessionId)) return;
      const payload: PredictionPayload = {
        sessionId,
        text: suggestion,
        forEntryId,
        lastUserEntryId: lastUserEntryId ?? null,
        createdAt: now(),
      };
      writePredictionAtomic(sessionId, payload);
    } catch (err) {
      if (record.cancelled) log("[xh-suggest] request invalidated");
      else if (controller.signal.aborted) log("[xh-suggest] request timed out");
      else log("[xh-suggest] request failed: " + errorMessage(err));
    } finally {
      if (record.delayTimer !== null) {
        try {
          cancelTimeout(record.delayTimer);
        } catch {
          // Ignore timer cancellation errors.
        }
        record.delayTimer = null;
      }
      if (record.timer !== null) {
        try {
          cancelTimeout(record.timer);
        } catch {
          // Ignore timer cancellation errors.
        }
        record.timer = null;
      }
      try {
        controller.signal.removeEventListener("abort", onAbort);
      } catch {
        // Ignore listener removal errors.
      }
      if (active.get(key) === record) active.delete(key);
    }
  }

  function invalidateSession(
    ctx: ExtensionContext | undefined,
    options: { deletePrediction: boolean; clearCapture: boolean },
  ): void {
    const key = sessionKeyOf(ctx);
    abortActive(key);
    if (options.clearCapture) captures.delete(key);
    if (options.deletePrediction) deletePredictionFile(rawSessionIdOf(ctx));
  }

  // --- Read-only capture of the main conversation's last request ------------

  pi.on("context_with_system", async (event, ctx) => {
    try {
      const key = sessionKeyOf(ctx);
      const capture = buildCaptureFromFullTranscript((event as any)?.messages);
      if (capture) captures.set(key, capture);
    } catch {
      // Capture must never interfere with the main request.
    }
    return undefined;
  });

  pi.on("context", async (event, ctx) => {
    try {
      const key = sessionKeyOf(ctx);
      const capture = buildCaptureFromContextEvent(event, ctx, pi, lastSystemPrompts.get(key));
      if (capture) captures.set(key, capture);
    } catch {
      // Capture must never interfere with the main request.
    }
    return undefined;
  });

  // --- Lifecycle / invalidation ---------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    shuttingDown = false;
    abortAll();
    captures.clear();
    lastSystemPrompts.clear();
    loadConfig(ctx);
    cleanupOldPredictions();
    updateStatus(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    const key = sessionKeyOf(ctx);
    abortActive(key);
    captures.delete(key);
    lastSystemPrompts.delete(key);
  });

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    abortAll();
    captures.clear();
    lastSystemPrompts.clear();
  });

  pi.on("input", async (_event, ctx) => {
    invalidateSession(ctx, { deletePrediction: true, clearCapture: true });
    return undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    const key = sessionKeyOf(ctx);
    rememberCtx(ctx);
    refreshConfig(ctx);
    try {
      if (typeof (event as any)?.systemPrompt === "string") {
        lastSystemPrompts.set(key, (event as any).systemPrompt);
      }
    } catch {
      // Ignore malformed events.
    }
    invalidateSession(ctx, { deletePrediction: true, clearCapture: true });
    return undefined;
  });

  pi.on("session_before_compact", async (_event, ctx) => {
    invalidateSession(ctx, { deletePrediction: true, clearCapture: true });
    return undefined;
  });

  pi.on("session_compact", async (_event, ctx) => {
    invalidateSession(ctx, { deletePrediction: true, clearCapture: true });
  });

  pi.on("model_select", async (_event, ctx) => {
    const key = sessionKeyOf(ctx);
    abortActive(key);
    captures.delete(key);
    lastSystemPrompts.delete(key);
  });

  // --- Background-task terminal events --------------------------------------

  try {
    (pi as any).events?.on?.(BACKGROUND_TERMINAL_CHANNEL, (payload: unknown) => {
      try {
        const task = isRecord(payload) && isRecord((payload as any).task) ? (payload as any).task : payload;
        const id = bgSnapshotId(task);
        if (id === "") return;
        const status = normalizeBgStatus((task as any)?.status);
        if (status === "terminal" || status === "running") {
          if (status === "terminal") terminalTaskIds.add(id);
        } else {
          // A terminal channel payload is authoritative even if status is shaped oddly.
          terminalTaskIds.add(id);
        }
      } catch {
        // Never let an exception escape the shared event bus.
      }
    });
  } catch {
    // Older hosts without pi.events rely on session entries only.
  }

  // --- Generation trigger ----------------------------------------------------

  pi.on("agent_settled", async (event, ctx) => {
    try {
      rememberCtx(ctx);
      // Turn end: re-read the user values file if its mtime changed before deciding.
      refreshConfig(ctx);
      if (shuttingDown) return;
      if ((event as any)?.aborted === true) return;
      if (!currentConfig.values.enabled) return;
      const sessionId = rawSessionIdOf(ctx);
      if (!isValidSessionId(sessionId)) return;
      const branch = getBranch(ctx);
      if (branch === null) return;
      const lastAssistant = findLastAssistantEntry(branch);
      if (!lastAssistant) return;
      const forEntryId =
        typeof lastAssistant.entry.id === "string" && lastAssistant.entry.id !== "" ? lastAssistant.entry.id : "";
      if (forEntryId === "") return;
      if (lastAssistant.message.stopReason !== "stop") return;
      if (hasPendingAskUser(branch)) return;
      if (isGateRejecting(branch)) return;
      const bg = analyzeBackgroundWork(branch, terminalTaskIds);
      if (bg.running || bg.uncertain) return;

      const key = sessionKeyOf(ctx);
      const modelChoice = currentConfig.values.model;
      const registry = (ctx as any).modelRegistry;
      if (!registry || typeof registry.streamSimple !== "function") return;

      let mode: "follow" | "specified";
      let capture: CapturedRequest | null = null;
      let recentMessages: any[] | undefined;
      let model: any;
      if (modelChoice === "") {
        mode = "follow";
        capture = captures.get(key) ?? null;
        if (!capture) return;
        model = (ctx as any).model;
        if (!model) return;
      } else {
        mode = "specified";
        const ref = splitModelRef(modelChoice);
        if (ref === null) {
          log('[xh-suggest] skip: invalid configured model "' + modelChoice + '"');
          return;
        }
        if (typeof registry.find !== "function") {
          log("[xh-suggest] skip: model registry cannot resolve " + modelChoice);
          return;
        }
        try {
          model = registry.find(ref.provider, ref.modelId);
        } catch (err) {
          log("[xh-suggest] skip: model " + modelChoice + " unavailable: " + errorMessage(err));
          return;
        }
        if (!model) {
          log("[xh-suggest] skip: model " + modelChoice + " unavailable or not logged in");
          return;
        }
        recentMessages = buildRecentHistoryMessages(branch, RECENT_HISTORY_TURNS);
      }

      const lastUser = findLastUserEntry(branch);
      const lastUserEntryId =
        lastUser && typeof lastUser.entry.id === "string" && lastUser.entry.id !== "" ? lastUser.entry.id : null;
      const lastUserText = lastUser ? messageText(lastUser.message) : "";

      // One side request per session: supersede any still-running request.
      abortActive(key);
      deletePredictionFile(sessionId);
      void runSuggestion({
        key,
        sessionId,
        mode,
        capture,
        recentMessages,
        ctx,
        model,
        registry,
        forEntryId,
        lastUserEntryId,
        lastUserText,
        maxChars: currentConfig.values.maxChars,
        timeoutMs: currentConfig.values.timeoutSeconds * 1000,
        delayMs: currentConfig.values.delaySeconds * 1000,
      });
    } catch (err) {
      log("[xh-suggest] settle check failed: " + errorMessage(err));
    }
  });

  // --- /suggest command (zero Token, silent) ---------------------------------

  pi.registerCommand("suggest", {
    description: "开启或关闭一轮结束后的下一句预测：/suggest [on|off|status]",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      rememberCtx(ctx);
      if (arg === "" || arg === "status") {
        refreshConfig(ctx);
        updateStatus(ctx, true);
        return;
      }
      if (arg === "on" || arg === "enable" || arg === "true" || arg === "1") {
        writeEnabledConfigAtomic(true);
        loadConfig(ctx);
        updateStatus(ctx);
        return;
      }
      if (arg === "off" || arg === "disable" || arg === "false" || arg === "0") {
        writeEnabledConfigAtomic(false);
        loadConfig(ctx);
        const key = sessionKeyOf(ctx);
        abortActive(key);
        deletePredictionFile(rawSessionIdOf(ctx));
        updateStatus(ctx);
        return;
      }
      try {
        (ctx as any)?.ui?.notify?.("不支持的参数「" + arg + "」，可选：/suggest on | off | status", "warning");
      } catch {
        // UI is optional.
      }
    },
  });
}

export default function xhSuggest(pi: ExtensionAPI): void {
  createXhSuggest(pi);
}
