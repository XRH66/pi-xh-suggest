// starter-slice1/extensions/xh-suggest/xhConfig.ts
// 本扩展的设置项。读取、校验、写 schema 都在共用的 extensionSettings.ts。

import * as fs from "node:fs";
import { isPlainRecord, readJsonFile, type SettingDefinition, type SettingOption, type SettingsDefinition } from "./extensionSettings.ts";

export interface XhSuggestValues {
  enabled: boolean;
  model: string;
  maxChars: number;
  delaySeconds: number;
  timeoutSeconds: number;
}

export const FOLLOW_SESSION_OPTION: SettingOption = { value: "", label: "跟随当前会话" };

// Defaults and ranges follow docs/HARNESS_SCHEDULING_V2_BATCH7.md section 7.5.
const ITEMS: readonly SettingDefinition[] = [
  {
    key: "enabled",
    label: "一轮结束后预测下一句",
    help: "关闭后不再预测。",
    type: "boolean",
    default: true,
    applies: "next_turn",
    env: "XH_SUGGEST_ENABLED",
  },
  {
    key: "model",
    label: "预测用的模型",
    help: "跟随当前会话最省；指定模型时只参考最近 6 轮对话，模型不可用时会跳过，不会退回当前会话的模型。",
    type: "model",
    default: "",
    applies: "next_turn",
    env: "XH_SUGGEST_MODEL",
  },
  {
    key: "maxChars",
    label: "预测最长字数",
    help: "预测文字超过这个字数会被丢弃。按字符计算，表情也算一个字。",
    type: "number",
    default: 50,
    min: 10,
    max: 120,
    step: 1,
    applies: "next_turn",
    env: "XH_SUGGEST_MAX_CHARS",
  },
  {
    key: "delaySeconds",
    label: "一轮结束后等多久再预测（秒）",
    help: "一轮结束并通过全部前置判断后，先等这么久再发预测请求；等待期间用户发消息或新一轮开始就取消。",
    type: "number",
    default: 2,
    min: 0,
    max: 10,
    step: 1,
    applies: "next_turn",
    env: "XH_SUGGEST_DELAY_SECONDS",
  },
  {
    key: "timeoutSeconds",
    label: "预测请求超时（秒）",
    help: "预测请求超过这个时间仍未完成就放弃，不显示错误。",
    type: "number",
    default: 8,
    min: 3,
    max: 30,
    step: 1,
    applies: "next_turn",
    env: "XH_SUGGEST_TIMEOUT_SECONDS",
  },
];

/** “预测用的模型”的可选项跟着当前可用的模型变，所以每次现拼。 */
export function suggestSettings(modelOptions: SettingOption[]): SettingsDefinition {
  return {
    extension: "xh-suggest",
    title: "下一句预测",
    description: "一轮回复结束后预测你下一句可能想说的话，显示在输入框上方。",
    items: ITEMS.map((item) => (item.type === "model" ? { ...item, options: modelOptions } : item)),
  };
}

/** Build the model dropdown options from ctx.modelRegistry.getAvailable(). First option is always follow-session. */
export function modelOptionsFromRegistry(registry: any): SettingOption[] {
  const options: SettingOption[] = [{ ...FOLLOW_SESSION_OPTION }];
  try {
    if (!registry || typeof registry.getAvailable !== "function") return options;
    const available = registry.getAvailable();
    if (!Array.isArray(available)) return options;
    const seen = new Set<string>([""]);
    for (const raw of available) {
      if (!isPlainRecord(raw)) continue;
      const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
      const id =
        typeof raw.id === "string" && raw.id.trim() !== ""
          ? raw.id.trim()
          : typeof raw.modelId === "string" && raw.modelId.trim() !== ""
            ? raw.modelId.trim()
            : "";
      if (provider === "" || id === "") continue;
      const value = provider + "/" + id;
      if (seen.has(value)) continue;
      seen.add(value);
      const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : id;
      const label = name === id ? value : name + "（" + value + "）";
      options.push({ value, label });
    }
  } catch {
    // Unavailable registry / throwing getAvailable: only the fixed follow-session option remains.
  }
  return options;
}

/** 旧版只有一个开关，存在 <piAgentRoot>/xh-suggest.json。 */
export function readLegacyEnabled(legacyPath: string): unknown {
  try {
    const parsed = readJsonFile(legacyPath);
    return isPlainRecord(parsed) ? parsed.enabled : undefined;
  } catch {
    return undefined;
  }
}

/** 整份用户设置，用于改一项后写回。没有文件返回 {}；读不了或写坏了返回 null，这时不能写。 */
export function readXhUserFile(valuesPath: string): Record<string, any> | null {
  if (!fs.existsSync(valuesPath)) return {};
  try {
    const parsed = readJsonFile(valuesPath);
    return isPlainRecord(parsed) && (parsed.values === undefined || isPlainRecord(parsed.values)) ? parsed : null;
  } catch {
    return null;
  }
}
