// starter-slice1/extensions/xh-suggest/index.ts
// Next-turn prompt suggestion extension for Pi 1.10+ (Win11 x64). This file only wires Pi's events to the parts:
//   requestCapture.ts   read-only copy of the main conversation's last request
//   backgroundWork.ts   is a background task still running (sessionHold.ts: is the user or a check being waited for)
//   sideRequest.ts      the one extra request: wait, send, filter, write; can be cancelled
//   suggestionText.ts   the instruction, and which answers are kept
//   predictionStore.ts  <piAgentRoot>/xh-suggest/next/<sessionId>.json
//   settingsState.ts    settings in effect and the status line (the items are in xhConfig.ts)
//   sessionBranch.ts    session id, last messages and their text

import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { analyzeBackgroundWork, terminalTaskIdOf } from "./backgroundWork.ts";
import { errorMessage, isPlainRecord as isRecord } from "./extensionSettings.ts";
import { createPredictionStore, isValidSessionId } from "./predictionStore.ts";
import { buildCaptureFromContextEvent, buildCaptureFromFullTranscript, type CapturedRequest } from "./requestCapture.ts";
import {
  buildRecentHistoryMessages,
  findLastMessage,
  getBranch,
  messageText,
  rawSessionIdOf,
  sessionKeyOf,
} from "./sessionBranch.ts";
import { hasPendingAskUser, isGateRejecting } from "./sessionHold.ts";
import { createSettingsState } from "./settingsState.ts";
import { createSideRequests, type SuggestionRequest, type TimerHandle } from "./sideRequest.ts";
import { XH_SUGGEST_SHORT_SYSTEM_PROMPT } from "./suggestionText.ts";

const BACKGROUND_TERMINAL_CHANNEL = "pi-background-tasks:terminal:v1";

export interface SuggestDeps {
  /** Root that holds xh-suggest.json, xh-config/ and xh-suggest/next/. Defaults to ~/.pi/agent. */
  piAgentRoot?: string;
  /** Optional explicit path of the old config file (tests). */
  configPath?: string;
  now?: () => number;
  setTimeout?: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout?: (handle: TimerHandle) => void;
  debugLog?: (message: string) => void;
  /** Environment source for the settings (tests inject; defaults to process.env). */
  env?: Record<string, string | undefined>;
}

function defaultAgentRoot(): string {
  // Tests that forget to inject a root must not touch the real one.
  if (process.env.NODE_TEST_CONTEXT) return path.join(os.tmpdir(), "xh-suggest-node-test-" + process.pid + "-" + Date.now());
  return path.join(os.homedir(), ".pi", "agent");
}

/** Exported for tests, which inject the root, clock, timers and log. */
export function createXhSuggest(pi: ExtensionAPI, deps: SuggestDeps = {}): void {
  const piAgentRoot = deps.piAgentRoot ?? defaultAgentRoot();
  const now = deps.now ?? (() => Date.now());
  const debugLog = deps.debugLog ?? ((message: string) => console.debug(message));

  function log(message: string): void {
    try {
      debugLog(message);
    } catch {
      // Logging must never escape into Pi's event bus.
    }
  }

  const settings = createSettingsState({ piAgentRoot, legacyPath: deps.configPath, env: deps.env ?? process.env, now, log });
  const predictions = createPredictionStore({ piAgentRoot, now, log });
  const requests = createSideRequests({
    pi,
    predictions,
    now,
    setTimeout: deps.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms)),
    clearTimeout: deps.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle)),
    log,
  });

  let shuttingDown = false;
  const captures = new Map<string, CapturedRequest>();
  const lastSystemPrompts = new Map<string, string>();
  const terminalTaskIds = new Set<string>();

  function forgetAll(): void {
    requests.cancelAll();
    captures.clear();
    lastSystemPrompts.clear();
  }

  /** The conversation moved on: the running request, the captured request and the shown prediction are all outdated. */
  function invalidate(ctx: ExtensionContext | undefined): void {
    const key = sessionKeyOf(ctx);
    requests.cancel(key);
    captures.delete(key);
    predictions.remove(rawSessionIdOf(ctx));
  }

  /** The model or the branch changed: what was captured no longer matches, but a shown prediction may stay. */
  function dropCapture(ctx: ExtensionContext | undefined): void {
    const key = sessionKeyOf(ctx);
    requests.cancel(key);
    captures.delete(key);
    lastSystemPrompts.delete(key);
  }

  // --- Read-only capture of the main conversation's last request ------------

  pi.on("context_with_system", async (event, ctx) => {
    try {
      const capture = buildCaptureFromFullTranscript((event as any)?.messages);
      if (capture) captures.set(sessionKeyOf(ctx), capture);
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

  pi.on("message_end", async (event, ctx) => {
    const message = (event as any)?.message;
    if (!isRecord(message) || message.role !== "assistant") return undefined;
    const capture = captures.get(sessionKeyOf(ctx));
    if (capture) capture.reply = message;
    return undefined;
  });

  // --- Lifecycle / invalidation ---------------------------------------------

  pi.on("session_start", async (_event, ctx) => {
    shuttingDown = false;
    forgetAll();
    settings.load(ctx);
    predictions.removeStale();
    settings.showStatus(ctx);
  });

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    forgetAll();
    if (typeof unsubscribeTerminal === "function") unsubscribeTerminal();
  });

  pi.on("input", async (_event, ctx) => {
    invalidate(ctx);
    return undefined;
  });

  pi.on("before_agent_start", async (event, ctx) => {
    settings.refresh(ctx);
    const systemPrompt = (event as any)?.systemPrompt;
    if (typeof systemPrompt === "string") lastSystemPrompts.set(sessionKeyOf(ctx), systemPrompt);
    invalidate(ctx);
    return undefined;
  });

  pi.on("session_before_compact", async (_event, ctx) => {
    invalidate(ctx);
    return undefined;
  });

  pi.on("session_compact", async (_event, ctx) => invalidate(ctx));
  pi.on("session_tree", async (_event, ctx) => dropCapture(ctx));
  pi.on("model_select", async (_event, ctx) => dropCapture(ctx));

  let unsubscribeTerminal: unknown;
  try {
    unsubscribeTerminal = (pi as any).events?.on?.(BACKGROUND_TERMINAL_CHANNEL, (payload: unknown) => {
      try {
        const id = terminalTaskIdOf(payload);
        if (id !== "") terminalTaskIds.add(id);
      } catch {
        // Never let an exception escape the shared event bus.
      }
    });
  } catch {
    // Older hosts without pi.events rely on session entries only.
  }

  // --- Generation trigger ----------------------------------------------------

  /** Which model reads what. Null when there is nothing suitable to ask or no model to ask. */
  function chooseSource(
    ctx: ExtensionContext,
    branch: any[],
    lastAssistant: any,
  ): Pick<SuggestionRequest, "model" | "systemPrompt" | "messages" | "tools" | "reuseSessionCache"> | null {
    const choice = settings.values.model;
    if (choice === "") {
      const captured = captures.get(sessionKeyOf(ctx));
      // Only the request this turn's final reply answered may be reused; anything else is stale.
      if (!captured?.reply || captured.reply.timestamp !== lastAssistant.timestamp) return null;
      const model = (ctx as any).model;
      if (!model) return null;
      // Append after the captured messages so the provider's cached prefix stays byte-identical.
      const messages = [...captured.messages, lastAssistant];
      return { model, systemPrompt: captured.systemPrompt, messages, tools: captured.tools, reuseSessionCache: true };
    }
    const slash = choice.indexOf("/");
    if (slash <= 0 || slash === choice.length - 1) {
      log('[xh-suggest] skip: invalid configured model "' + choice + '"');
      return null;
    }
    const registry = (ctx as any).modelRegistry;
    if (typeof registry.find !== "function") {
      log("[xh-suggest] skip: model registry cannot resolve " + choice);
      return null;
    }
    let model: any;
    try {
      model = registry.find(choice.slice(0, slash), choice.slice(slash + 1));
    } catch (err) {
      log("[xh-suggest] skip: model " + choice + " unavailable: " + errorMessage(err));
      return null;
    }
    if (!model) {
      log("[xh-suggest] skip: model " + choice + " unavailable or not logged in");
      return null;
    }
    const messages = buildRecentHistoryMessages(branch);
    return { model, systemPrompt: XH_SUGGEST_SHORT_SYSTEM_PROMPT, messages, tools: [], reuseSessionCache: false };
  }

  pi.on("agent_settled", async (event, ctx) => {
    try {
      settings.refresh(ctx);
      if (shuttingDown || (event as any)?.aborted === true || !settings.values.enabled) return;
      const sessionId = rawSessionIdOf(ctx);
      const branch = getBranch(ctx);
      if (!isValidSessionId(sessionId) || branch === null) return;
      const lastAssistant = findLastMessage(branch, "assistant");
      const forEntryId = lastAssistant?.entry.id;
      if (typeof forEntryId !== "string" || forEntryId === "") return;
      if (lastAssistant!.message.stopReason !== "stop") return;
      if (hasPendingAskUser(branch) || isGateRejecting(branch)) return;
      const background = analyzeBackgroundWork(branch, terminalTaskIds);
      if (background.running || background.uncertain) return;

      const registry = (ctx as any).modelRegistry;
      if (!registry || typeof registry.streamSimple !== "function") return;
      const source = chooseSource(ctx, branch, lastAssistant!.message);
      if (source === null) return;

      const lastUser = findLastMessage(branch, "user");
      const lastUserEntryId = lastUser?.entry.id;

      // One side request per session: supersede any still-running request.
      const key = sessionKeyOf(ctx);
      requests.cancel(key);
      predictions.remove(sessionId);
      void requests.run(key, {
        ...source,
        sessionId,
        registry,
        forEntryId,
        lastUserEntryId: typeof lastUserEntryId === "string" && lastUserEntryId !== "" ? lastUserEntryId : null,
        lastUserText: messageText(lastUser?.message),
        maxChars: settings.values.maxChars,
        timeoutMs: settings.values.timeoutSeconds * 1000,
        delayMs: settings.values.delaySeconds * 1000,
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
      if (arg === "" || arg === "status") {
        settings.refresh(ctx);
        settings.showStatus(ctx, true);
        return;
      }
      const enable = ["on", "enable", "true", "1"].includes(arg);
      if (enable || ["off", "disable", "false", "0"].includes(arg)) {
        if (!settings.setEnabled(enable, ctx)) return;
        settings.load(ctx);
        if (!enable) {
          requests.cancel(sessionKeyOf(ctx));
          predictions.remove(rawSessionIdOf(ctx));
        }
        settings.showStatus(ctx);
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
