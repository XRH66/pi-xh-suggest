// starter-slice1/extensions/xh-suggest/settingsState.ts
// The settings in effect, the status line that shows them, and the on/off switch behind /suggest.

import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSettingsStore, modelOptionsFromRegistry, settingsPaths, writeJsonFileAtomic, type EffectiveSetting } from "./extensionSettings.ts";
import { FOLLOW_SESSION_OPTION, readLegacyEnabled, readXhUserFile, suggestSettings, type XhSuggestValues } from "./xhConfig.ts";

const SOURCE_LABELS: Record<string, string> = { file: "用户设置", env: "环境变量", default: "默认" };

export interface SettingsState {
  readonly values: Readonly<XhSuggestValues>;
  load(ctx: ExtensionContext | undefined): void;
  /** Re-reads the user values file only when it changed (turn start, turn end, status). */
  refresh(ctx: ExtensionContext | undefined): void;
  showStatus(ctx: ExtensionContext | undefined, detailed?: boolean): void;
  /** Returns false, and tells the user, when nothing was written. */
  setEnabled(enabled: boolean, ctx: ExtensionContext | undefined): boolean;
}

export function createSettingsState(options: {
  piAgentRoot: string;
  /** The old one-switch config file. */
  legacyPath?: string;
  env: Record<string, string | undefined>;
  now: () => number;
  log: (message: string) => void;
}): SettingsState {
  const { piAgentRoot, env, now, log } = options;
  const legacyPath = options.legacyPath ?? path.join(piAgentRoot, "xh-suggest.json");
  const { valuesPath } = settingsPaths(piAgentRoot, "xh-suggest");
  let lastCtx: ExtensionContext | undefined;

  function rememberCtx(ctx: ExtensionContext | undefined): void {
    if (ctx !== undefined && ctx !== null) lastCtx = ctx;
  }

  function definition() {
    let registry: unknown = null;
    try {
      registry = (lastCtx as any)?.modelRegistry;
    } catch {
      // A stale ctx throws on access; fall back to the fixed option.
    }
    return suggestSettings(modelOptionsFromRegistry(registry, FOLLOW_SESSION_OPTION));
  }

  // Reads the settings and writes the schema right away; until a ctx arrives the model list has only "follow the session".
  const store = createSettingsStore<XhSuggestValues>(definition, {
    piAgentRoot,
    env,
    log,
    now,
    legacyValue: (key) => (key === "enabled" ? readLegacyEnabled(legacyPath) : undefined),
  });

  function describeEffective(): string {
    const parts: string[] = [];
    for (const item of definition().items) {
      const entry = (store.effective as Record<string, EffectiveSetting>)[item.key];
      if (!entry) continue;
      let display = String(entry.value);
      if (item.type === "boolean") display = entry.value === true ? "开启" : "关闭";
      else if (item.type === "model" && entry.value === "") display = "跟随当前会话";
      parts.push(item.label + "=" + display + "（" + (SOURCE_LABELS[entry.source] ?? entry.source) + "）");
    }
    return parts.join("；");
  }

  function showStatus(ctx: ExtensionContext | undefined, detailed = false): void {
    try {
      const head = store.values.enabled ? "下一句预测: 开启" : "下一句预测: 关闭";
      (ctx as any)?.ui?.setStatus?.("xh_suggest", detailed ? head + " · " + describeEffective() : head);
    } catch {
      // UI is optional (headless / tests).
    }
  }

  return {
    get values() {
      return store.values;
    },
    load(ctx) {
      rememberCtx(ctx);
      store.load();
    },
    refresh(ctx) {
      rememberCtx(ctx);
      if (store.refresh()) showStatus(ctx);
    },
    showStatus,
    setEnabled(enabled, ctx) {
      const file = readXhUserFile(valuesPath);
      const saved =
        file !== null &&
        writeJsonFileAtomic(valuesPath, { ...file, values: { ...file.values, enabled }, updatedAt: now() }, log, "xh-suggest");
      if (saved) return true;
      try {
        (ctx as any)?.ui?.notify?.((file === null ? "配置文件读不了，没有改动：" : "配置没有写成，没有改动：") + valuesPath, "error");
      } catch {
        // UI is optional.
      }
      return false;
    },
  };
}
