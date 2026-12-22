// sessionHold.ts
// 从会话记录判断现在能不能自动说话：在等用户回答，或收尾检查没通过。
// xh-resilience 与 xh-suggest 各带一份，内容必须一致（tools/gateway/sharedCopies.test.mjs 会检查）。

const ASK_USER_ANSWERS_CUSTOM_TYPE = "pi-web.ask.answers";

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isInterventionToolResult(message: any): boolean {
  if (!isRecord(message) || message.role !== "toolResult" || message.isError === true) return false;
  if (!isRecord(message.details)) return false;
  if (message.details.interventionRequired === true) return true;
  if (message.toolName === "ask_user" && isRecord(message.details.ask)) return true;
  return false;
}

/**
 * Pending ask_user (or any interventionRequired tool result): the latest conversation-moving message is
 * that tool result. Passive custom entries are skipped; an ask.answers custom message or any later
 * user/assistant/toolResult message closes the question.
 */
export function hasPendingAskUser(branch: unknown[]): boolean {
  if (!Array.isArray(branch)) return false;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index] as any;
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
 * - latest orch_settle_gate rejection before any orch_task_state reset => rejecting;
 * - orch_task_state.settleRetries > 0 => still in the rejection loop;
 * - unknown orch_task_state shape => conservative true;
 * - new user turn / compaction boundary / reset to 0 => false.
 */
export function isGateRejecting(branch: unknown[]): boolean {
  if (!Array.isArray(branch)) return false;
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index] as any;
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
