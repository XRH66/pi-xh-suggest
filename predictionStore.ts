// starter-slice1/extensions/xh-suggest/predictionStore.ts
// The prediction files the X Harness gateway reads: <piAgentRoot>/xh-suggest/next/<sessionId>.json.

import * as fs from "node:fs";
import * as path from "node:path";
import { errorMessage } from "./extensionSettings.ts";

export const STALE_PREDICTION_MS = 24 * 60 * 60 * 1000;

// Keep in step with the session id check of the gateway's next-prompt endpoint (tools/gateway/nextPrompt.mjs).
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export interface PredictionPayload {
  sessionId: string;
  text: string;
  forEntryId: string;
  lastUserEntryId: string | null;
  createdAt: number;
}

export interface PredictionStore {
  /** Atomic. Never throws; a failure is only logged. */
  write(payload: PredictionPayload): void;
  /** Does nothing for a missing file or an unusable session id. */
  remove(sessionId: string | null): void;
  /** Deletes files older than a day, whatever session they belong to. */
  removeStale(): void;
}

export function isValidSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === "string" && SESSION_ID_PATTERN.test(sessionId);
}

export function createPredictionStore(options: {
  piAgentRoot: string;
  now: () => number;
  log: (message: string) => void;
}): PredictionStore {
  const { now, log } = options;
  const directory = path.join(options.piAgentRoot, "xh-suggest", "next");
  let tmpCounter = 0;

  return {
    write(payload) {
      if (!isValidSessionId(payload.sessionId)) return;
      const target = path.join(directory, payload.sessionId + ".json");
      const tmp = target + "." + process.pid + "." + ++tmpCounter + ".tmp";
      try {
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(tmp, JSON.stringify(payload), "utf8");
        fs.renameSync(tmp, target);
      } catch (err) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Best-effort cleanup of the temp file.
        }
        log("[xh-suggest] failed to write prediction: " + errorMessage(err));
      }
    },

    remove(sessionId) {
      if (!isValidSessionId(sessionId)) return;
      try {
        fs.unlinkSync(path.join(directory, sessionId + ".json"));
      } catch (err: any) {
        if (err && err.code === "ENOENT") return;
        log("[xh-suggest] failed to delete prediction: " + errorMessage(err));
      }
    },

    removeStale() {
      let names: string[];
      try {
        names = fs.readdirSync(directory);
      } catch {
        return;
      }
      const current = now();
      for (const name of names) {
        try {
          const full = path.join(directory, name);
          const stat = fs.lstatSync(full);
          if (stat.isFile() && current - stat.mtimeMs > STALE_PREDICTION_MS) fs.unlinkSync(full);
        } catch {
          // Ignore entries that vanished or cannot be removed.
        }
      }
    },
  };
}
