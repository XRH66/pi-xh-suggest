// starter-slice1/extensions/xh-suggest/sideRequest.ts
// The one short extra request per session that asks for the next message: wait, send, filter, write.
// It can be cancelled at any point; nothing is written once it has been.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { errorMessage, isPlainRecord as isRecord } from "./extensionSettings.ts";
import type { PredictionStore } from "./predictionStore.ts";
import { filterSuggestion, NEXT_PROMPT_INSTRUCTION } from "./suggestionText.ts";

export const SUGGESTION_MAX_TOKENS = 60;

export type TimerHandle = any;

export interface SuggestionRequest {
  sessionId: string;
  model: any;
  registry: any;
  /** What the model reads before the instruction. */
  systemPrompt: string;
  messages: any[];
  tools: any[];
  /** Send the session id along, so the provider can reuse the main conversation's cached prefix. */
  reuseSessionCache: boolean;
  forEntryId: string;
  lastUserEntryId: string | null;
  lastUserText: string;
  maxChars: number;
  timeoutMs: number;
  delayMs: number;
}

export interface SideRequests {
  /** Never rejects. The caller cancels the previous request of the same key first. */
  run(key: string, request: SuggestionRequest): Promise<void>;
  cancel(key: string): void;
  cancelAll(): void;
}

interface ActiveRequest {
  controller: AbortController;
  timer: TimerHandle | null;
  delayTimer: TimerHandle | null;
  cancelled: boolean;
}

function unrefTimer(timer: TimerHandle): void {
  if (timer && typeof timer === "object" && typeof timer.unref === "function") {
    try {
      timer.unref();
    } catch {
      // Ignore injected timer handles without a usable unref.
    }
  }
}

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason;
  return reason instanceof Error ? reason : new Error("xh-suggest cancelled");
}

function streamErrorMessage(event: Record<string, any>): string {
  const detail = isRecord(event.error) ? event.error.errorMessage : event.error;
  return typeof detail === "string" && detail !== "" ? detail : "suggestion provider failed";
}

async function consumeStream(stream: any, signal: AbortSignal): Promise<{ text: string; message: any }> {
  let streamedText = "";
  let finalMessage: any;
  if (stream === null || stream === undefined || typeof stream[Symbol.asyncIterator] !== "function") {
    throw new Error("suggestion provider returned no stream");
  }
  for await (const event of stream) {
    if (!isRecord(event)) continue;
    if (event.type === "text_delta" && typeof event.delta === "string") streamedText += event.delta;
    else if (event.type === "done" && isRecord(event.message)) finalMessage = event.message;
    else if (event.type === "error") throw new Error(streamErrorMessage(event));
    if (signal.aborted) throw abortReason(signal);
  }
  if (signal.aborted) throw abortReason(signal);
  let text = streamedText;
  if (Array.isArray(finalMessage?.content)) {
    text = finalMessage.content
      .filter((part: any) => isRecord(part) && part.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("");
  } else if (typeof finalMessage?.content === "string") {
    text = finalMessage.content;
  }
  return { text, message: finalMessage };
}

export function createSideRequests(options: {
  pi: ExtensionAPI;
  predictions: PredictionStore;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
  log: (message: string) => void;
}): SideRequests {
  const { pi, predictions, now, log } = options;
  const active = new Map<string, ActiveRequest>();

  function clearTimers(record: ActiveRequest): void {
    for (const name of ["delayTimer", "timer"] as const) {
      if (record[name] === null) continue;
      try {
        options.clearTimeout(record[name]);
      } catch {
        // Ignore injected timer handles that fail to clear.
      }
      record[name] = null;
    }
  }

  function cancel(key: string): void {
    const record = active.get(key);
    if (!record) return;
    active.delete(key);
    record.cancelled = true;
    clearTimers(record);
    record.controller.abort(new Error("xh-suggest invalidated"));
  }

  function recordUsage(message: any, model: any): void {
    try {
      if (!isRecord(message) || !isRecord(message.usage)) return;
      const pick = (first: unknown, second: unknown): string =>
        typeof first === "string" && first !== "" ? first : typeof second === "string" ? second : "";
      const appendUsage = (pi as any).appendUsage;
      if (typeof appendUsage !== "function") return;
      appendUsage.call(pi, {
        kind: "xh-suggest",
        provider: pick(message.provider, model?.provider),
        model: pick(message.model, model?.id),
        usage: message.usage,
        note: "next-prompt suggestion",
      });
    } catch (err) {
      log("[xh-suggest] failed to record usage: " + errorMessage(err));
    }
  }

  async function run(key: string, request: SuggestionRequest): Promise<void> {
    const { sessionId, delayMs } = request;
    const controller = new AbortController();
    const { signal } = controller;
    const record: ActiveRequest = { controller, timer: null, delayTimer: null, cancelled: false };
    active.set(key, record);
    const isDropped = (): boolean => record.cancelled || signal.aborted || active.get(key) !== record;

    let onAbort = (): void => {};
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(abortReason(signal));
      signal.addEventListener("abort", onAbort, { once: true });
    });

    try {
      if (delayMs > 0) {
        await Promise.race([
          aborted,
          new Promise<void>((resolve) => {
            record.delayTimer = options.setTimeout(() => {
              record.delayTimer = null;
              resolve();
            }, delayMs);
            unrefTimer(record.delayTimer);
          }),
        ]);
        signal.throwIfAborted();
        if (isDropped()) return;
      }

      record.timer = options.setTimeout(() => {
        if (!signal.aborted) controller.abort(new Error("xh-suggest timed out"));
      }, request.timeoutMs);
      unrefTimer(record.timer);

      const context: Record<string, unknown> = {
        systemPrompt: request.systemPrompt,
        messages: [...request.messages, { role: "user", content: NEXT_PROMPT_INSTRUCTION, timestamp: now() }],
      };
      if (request.tools.length > 0) context.tools = request.tools;
      const streamOptions: Record<string, unknown> = {
        maxTokens: SUGGESTION_MAX_TOKENS,
        reasoning: "off",
        cacheRetention: "none",
        disableContinuation: true,
        signal,
      };
      if (request.reuseSessionCache) streamOptions.sessionId = sessionId;

      const stream = request.registry.streamSimple(request.model, context, streamOptions);
      const result = await Promise.race([aborted, consumeStream(stream, signal)]);
      if (isDropped()) return;

      recordUsage(result.message, request.model);

      const text = filterSuggestion(result.text, request.lastUserText, request.maxChars);
      if (text === null || isDropped()) return;
      predictions.write({
        sessionId,
        text,
        forEntryId: request.forEntryId,
        lastUserEntryId: request.lastUserEntryId,
        createdAt: now(),
      });
    } catch (err) {
      if (record.cancelled) log("[xh-suggest] request invalidated");
      else if (signal.aborted) log("[xh-suggest] request timed out");
      else log("[xh-suggest] request failed: " + errorMessage(err));
    } finally {
      clearTimers(record);
      signal.removeEventListener("abort", onAbort);
      if (active.get(key) === record) active.delete(key);
    }
  }

  return {
    run,
    cancel,
    cancelAll() {
      for (const key of [...active.keys()]) cancel(key);
    },
  };
}
