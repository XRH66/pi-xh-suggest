// starter-slice1/extensions/xh-suggest/backgroundWork.ts
// Is a background task of this session still running? Then the model will be woken again and no prediction is made.

import { isPlainRecord as isRecord } from "./extensionSettings.ts";

const TERMINAL_BG_STATUSES = new Set([
  "completed",
  "failed",
  "killed",
  "cancelled",
  "canceled",
  "exited",
  "finished",
]);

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

/** Task id in a payload of the "task ended" channel, or "". A task still reported as running is not ended. */
export function terminalTaskIdOf(payload: unknown): string {
  const task = isRecord(payload) && isRecord(payload.task) ? payload.task : payload;
  if (isRecord(task) && normalizeBgStatus(task.status) === "running") return "";
  return bgSnapshotId(task);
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
  } else state.uncertain = true;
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
        } else state.uncertain = true;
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
        } else state.uncertain = true;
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
