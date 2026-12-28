// extensions/xh-suggest/xhConfig.ts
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

const ITEMS: readonly SettingDefinition[] = [
  {
    key: "enabled",
    label: "每轮结束后预测下一条输入",
    help: "关闭后不再预测",
    type: "boolean",
    default: true,
    applies: "next_turn",
    env: "XH_SUGGEST_ENABLED",
  },
  {
    key: "model",
    label: "预测模型",
    help: "跟随当前会话最节省。指定模型时仅参考最近 6 轮对话，模型不可用时跳过，不会改用当前会话的模型。",
    type: "model",
    default: "",
    applies: "next_turn",
    env: "XH_SUGGEST_MODEL",
  },
  {
    key: "maxChars",
    label: "预测最长字数",
    help: "预测内容超过该字数时丢弃，按字符计算，表情计为一个字",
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
    label: "每轮结束后的预测等待时间（秒）",
    help: "每轮结束后等待该时长再发送预测请求，等待期间发送消息或开始新一轮则取消",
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
    help: "预测请求超过该时长仍未完成则放弃，不显示错误",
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
    title: "输入预测",
    description: "每轮回复结束后预测下一条输入，显示在输入框上方",
    items: ITEMS.map((item) => (item.type === "model" ? { ...item, options: modelOptions } : item)),
  };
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
