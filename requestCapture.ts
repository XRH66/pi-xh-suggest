// starter-slice1/extensions/xh-suggest/requestCapture.ts
// A copy of the main conversation's last request: Pi AgentMessage[] -> LLM messages, system prompt and tools.
// Mirrors convertToLlm in pi-coding-agent dist/core/messages.js without a runtime import.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPlainRecord as isRecord } from "./extensionSettings.ts";
import { contentText } from "./sessionBranch.ts";

export interface CapturedRequest {
  systemPrompt: string;
  messages: any[];
  tools: any[];
  /** The assistant reply that answered this request; the request itself was captured before it existed. */
  reply?: any;
}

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

function renderSystemMessageText(message: any): string {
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
