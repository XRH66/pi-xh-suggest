// starter-slice1/extensions/xh-suggest/sessionBranch.ts
// Read-only lookups in the current session: its id, its last messages and their text.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPlainRecord as isRecord } from "./extensionSettings.ts";

export const RECENT_HISTORY_TURNS = 6;
export const TOOL_RESULT_MAX_CHARS = 200;

export function getBranch(ctx: ExtensionContext | undefined): any[] | null {
  try {
    const branch = (ctx as any)?.sessionManager?.getBranch?.();
    return Array.isArray(branch) ? branch : null;
  } catch {
    return null;
  }
}

export function rawSessionIdOf(ctx: ExtensionContext | undefined): string | null {
  try {
    const value = (ctx as any)?.sessionManager?.getSessionId?.();
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

export function sessionKeyOf(ctx: ExtensionContext | undefined): string {
  return rawSessionIdOf(ctx) ?? "__default__";
}

export function findLastMessage(branch: any[], role: "user" | "assistant"): { entry: any; message: any } | null {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (isRecord(entry) && entry.type === "message" && isRecord(entry.message) && entry.message.role === role) {
      return { entry, message: entry.message };
    }
  }
  return null;
}

export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("\n");
}

export function messageText(message: any): string {
  return isRecord(message) ? contentText(message.content) : "";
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
