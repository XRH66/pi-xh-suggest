// starter-slice1/extensions/xh-suggest/xhConfig.ts
// Batch 7 section 7.2 shared xh-config convention for the xh-suggest extension.
//
// - Schema:   <piAgentRoot>/xh-config/xh-suggest.schema.json (written by this extension, atomic)
// - Values:   <piAgentRoot>/xh-config/xh-suggest.json        (written by the gateway / /suggest, read-only here)
// - Precedence: user values file > legacy xh-suggest.json (enabled only) > environment variable > default.
// - Invalid item values are ignored (with a log line) and fall through to the next source.
// - Missing or corrupt files fall back silently to environment variables and defaults.

import * as fs from "node:fs";
import * as path from "node:path";

export const XH_CONFIG_DIR_NAME = "xh-config";
export const XH_SUGGEST_EXTENSION = "xh-suggest";
export const XH_SUGGEST_TITLE = "下一句预测";
export const XH_SUGGEST_DESCRIPTION = "一轮回复结束后预测你下一句可能想说的话，显示在输入框上方。";
export const XH_SUGGEST_SCHEMA_VERSION = 1;
export const XH_SUGGEST_VALUES_FILE = "xh-suggest.json";
export const XH_SUGGEST_SCHEMA_FILE = "xh-suggest.schema.json";
export const XH_SUGGEST_LEGACY_FILE = "xh-suggest.json";

export type XhConfigSource = "file" | "env" | "default";
export type XhConfigValueType = "number" | "boolean" | "enum" | "model";
export type XhConfigApplies = "next_turn" | "restart";

export interface XhConfigOption {
  value: string;
  label: string;
}

export interface XhConfigItem {
  key: string;
  label: string;
  help: string;
  type: XhConfigValueType;
  default: number | boolean | string;
  min?: number;
  max?: number;
  step?: number;
  options?: XhConfigOption[];
  applies: XhConfigApplies;
}

export interface XhConfigEffectiveEntry {
  value: number | boolean | string;
  source: XhConfigSource;
}

export interface XhSuggestValues {
  enabled: boolean;
  model: string;
  maxChars: number;
  delaySeconds: number;
  timeoutSeconds: number;
}

export type XhSuggestEffective = Record<keyof XhSuggestValues, XhConfigEffectiveEntry>;

export interface XhSuggestConfig {
  values: XhSuggestValues;
  effective: XhSuggestEffective;
  /** Raw values object read from the user values file (used to preserve other keys on /suggest writes). */
  userValues: Record<string, unknown>;
  mtimeMs: number | null;
}

export interface XhSuggestSchema {
  extension: string;
  title: string;
  description: string;
  version: number;
  items: XhConfigItem[];
  effective: XhSuggestEffective;
  writtenAt: number;
}

export const FOLLOW_SESSION_OPTION: XhConfigOption = { value: "", label: "跟随当前会话" };

// Defaults and ranges follow docs/HARNESS_SCHEDULING_V2_BATCH7.md section 7.5.
export const XH_SUGGEST_DEFAULTS: XhSuggestValues = {
  enabled: true,
  model: "",
  maxChars: 50,
  delaySeconds: 2,
  timeoutSeconds: 8,
};

interface XhSuggestItemDef extends Omit<XhConfigItem, "options"> {
  env: string;
}

const XH_SUGGEST_ITEM_DEFS: readonly XhSuggestItemDef[] = [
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

export interface XhSuggestConfigPaths {
  configDir: string;
  valuesPath: string;
  schemaPath: string;
  legacyPath: string;
}

export function xhSuggestConfigPaths(piAgentRoot: string, legacyConfigPath?: string): XhSuggestConfigPaths {
  const configDir = path.join(piAgentRoot, XH_CONFIG_DIR_NAME);
  return {
    configDir,
    valuesPath: path.join(configDir, XH_SUGGEST_VALUES_FILE),
    schemaPath: path.join(configDir, XH_SUGGEST_SCHEMA_FILE),
    legacyPath: legacyConfigPath ?? path.join(piAgentRoot, XH_SUGGEST_LEGACY_FILE),
  };
}

export function isPlainRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeLog(log: ((message: string) => void) | undefined, message: string): void {
  try {
    if (log) log(message);
  } catch {
    // Logging must never break config loading.
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && typeof err.message === "string") return err.message;
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}

/** Build the model dropdown options from ctx.modelRegistry.getAvailable(). First option is always follow-session. */
export function modelOptionsFromRegistry(registry: any): XhConfigOption[] {
  const options: XhConfigOption[] = [{ ...FOLLOW_SESSION_OPTION }];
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

function normalizeModelOptions(modelOptions: readonly XhConfigOption[] | undefined): XhConfigOption[] {
  const result: XhConfigOption[] = [{ ...FOLLOW_SESSION_OPTION }];
  const seen = new Set<string>([""]);
  if (Array.isArray(modelOptions)) {
    for (const option of modelOptions) {
      if (!isPlainRecord(option)) continue;
      const value = typeof option.value === "string" ? option.value : "";
      if (value === "" || seen.has(value)) continue;
      const label = typeof option.label === "string" && option.label !== "" ? option.label : value;
      seen.add(value);
      result.push({ value, label });
    }
  }
  return result;
}

export function buildXhSuggestItems(modelOptions?: readonly XhConfigOption[]): XhConfigItem[] {
  const options = normalizeModelOptions(modelOptions);
  return XH_SUGGEST_ITEM_DEFS.map((def) => {
    const item: XhConfigItem = {
      key: def.key,
      label: def.label,
      help: def.help,
      type: def.type,
      default: def.default,
      applies: def.applies,
    };
    if (def.type === "model") item.options = options.map((option) => ({ ...option }));
    if (typeof def.min === "number") item.min = def.min;
    if (typeof def.max === "number") item.max = def.max;
    if (typeof def.step === "number") item.step = def.step;
    return item;
  });
}

/** Return null when valid, or a short reason. Model values may reference an unavailable model (request-time skip). */
export function validateXhItemValue(item: XhConfigItem, value: unknown): string | null {
  switch (item.type) {
    case "boolean":
      return typeof value === "boolean" ? null : "必须是 true 或 false";
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "必须是有限数字";
      if (typeof item.min === "number" && value < item.min) return "不能小于 " + item.min;
      if (typeof item.max === "number" && value > item.max) return "不能大于 " + item.max;
      return null;
    }
    case "enum": {
      if (typeof value !== "string") return "必须是字符串";
      const options = Array.isArray(item.options) ? item.options : [];
      return options.some((option) => option.value === value) ? null : "不在可选项里";
    }
    case "model": {
      if (typeof value !== "string") return "必须是字符串";
      if (value === "") return null;
      const slash = value.indexOf("/");
      if (slash <= 0 || slash === value.length - 1) return "格式应为 provider/modelId";
      return null;
    }
    default:
      return "未知的配置类型";
  }
}

function parseEnvValue(item: XhConfigItem, raw: string): unknown {
  if (item.type === "boolean") {
    const normalized = raw.trim().toLowerCase();
    if (["1", "true", "on", "yes"].includes(normalized)) return true;
    if (["0", "false", "off", "no"].includes(normalized)) return false;
    return undefined;
  }
  if (item.type === "number") {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (item.type === "model") {
    const trimmed = raw.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  return raw;
}

function readLegacyEnabled(legacyPath: string): unknown {
  try {
    if (!fs.existsSync(legacyPath)) return undefined;
    const parsed = JSON.parse(fs.readFileSync(legacyPath, "utf8"));
    if (isPlainRecord(parsed) && Object.prototype.hasOwnProperty.call(parsed, "enabled")) return parsed.enabled;
  } catch {
    // Corrupt / unreadable legacy file: fall through to env/default.
  }
  return undefined;
}

function statMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

export interface ResolveXhSuggestConfigOptions {
  piAgentRoot: string;
  legacyConfigPath?: string;
  modelOptions?: readonly XhConfigOption[];
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
  now?: () => number;
}

/** Resolve the effective xh-suggest settings from user values file, legacy file, env and defaults. */
export function resolveXhSuggestConfig(options: ResolveXhSuggestConfigOptions): XhSuggestConfig {
  const env = options.env ?? process.env;
  const log = options.log;
  const paths = xhSuggestConfigPaths(options.piAgentRoot, options.legacyConfigPath);
  const mtimeMs = statMtimeMs(paths.valuesPath);

  let userValues: Record<string, unknown> = {};
  let fileExisted = false;
  try {
    fileExisted = fs.existsSync(paths.valuesPath);
    if (fileExisted) {
      const parsed = JSON.parse(fs.readFileSync(paths.valuesPath, "utf8"));
      if (isPlainRecord(parsed) && isPlainRecord(parsed.values)) {
        userValues = parsed.values;
      } else {
        safeLog(log, "[xh-suggest] config file has an unexpected shape; using fallbacks");
      }
    }
  } catch (err) {
    safeLog(log, "[xh-suggest] config file is unreadable or corrupt; using fallbacks: " + errorMessage(err));
    userValues = {};
  }
  if (!fileExisted) userValues = {};

  const legacyEnabled = readLegacyEnabled(paths.legacyPath);
  const items = buildXhSuggestItems(options.modelOptions);
  const values = { ...XH_SUGGEST_DEFAULTS } as Record<string, number | boolean | string>;
  const effective = {} as Record<string, XhConfigEffectiveEntry>;

  for (const item of items) {
    let resolved: { value: number | boolean | string; source: XhConfigSource } | null = null;
    if (Object.prototype.hasOwnProperty.call(userValues, item.key)) {
      const raw = userValues[item.key];
      const reason = validateXhItemValue(item, raw);
      if (reason === null) {
        resolved = { value: raw as number | boolean | string, source: "file" };
      } else {
        safeLog(log, '[xh-suggest] ignore invalid setting "' + item.key + '" from user config: ' + reason);
      }
    }

    if (resolved === null && item.key === "enabled" && legacyEnabled !== undefined) {
      const reason = validateXhItemValue(item, legacyEnabled);
      if (reason === null) {
        resolved = { value: legacyEnabled as boolean, source: "file" };
      } else {
        safeLog(log, '[xh-suggest] ignore invalid setting "enabled" from legacy config: ' + reason);
      }
    }

    if (resolved === null) {
      const def = XH_SUGGEST_ITEM_DEFS.find((entry) => entry.key === item.key);
      const envName = def?.env;
      if (envName && typeof env[envName] === "string") {
        const parsedEnv = parseEnvValue(item, env[envName] as string);
        if (parsedEnv === undefined) {
          safeLog(log, '[xh-suggest] ignore invalid environment value ' + envName + ' for setting "' + item.key + '"');
        } else {
          const reason = validateXhItemValue(item, parsedEnv);
          if (reason === null) {
            resolved = { value: parsedEnv as number | boolean | string, source: "env" };
          } else {
            safeLog(
              log,
              '[xh-suggest] ignore invalid environment value ' + envName + ' for setting "' + item.key + '": ' + reason,
            );
          }
        }
      }
    }

    if (resolved === null) resolved = { value: item.default, source: "default" };
    values[item.key] = resolved.value;
    effective[item.key] = { value: resolved.value, source: resolved.source };
  }

  return {
    values: values as unknown as XhSuggestValues,
    effective: effective as unknown as XhSuggestEffective,
    userValues,
    mtimeMs,
  };
}

export function buildXhSuggestSchema(
  config: XhSuggestConfig,
  modelOptions: readonly XhConfigOption[] | undefined,
  writtenAt: number,
): XhSuggestSchema {
  const items = buildXhSuggestItems(modelOptions);
  const effective = {} as Record<string, XhConfigEffectiveEntry>;
  for (const item of items) {
    const entry = config.effective[item.key as keyof XhSuggestEffective];
    effective[item.key] = entry
      ? { value: entry.value, source: entry.source }
      : { value: item.default, source: "default" };
  }
  return {
    extension: XH_SUGGEST_EXTENSION,
    title: XH_SUGGEST_TITLE,
    description: XH_SUGGEST_DESCRIPTION,
    version: XH_SUGGEST_SCHEMA_VERSION,
    items,
    effective: effective as unknown as XhSuggestEffective,
    writtenAt,
  };
}

let tmpCounter = 0;

/** Atomic JSON write (same-directory temp file + rename). Never throws; returns false and logs on failure. */
export function writeJsonFileAtomic(
  filePath: string,
  data: unknown,
  log?: (message: string) => void,
  label = "xh-suggest",
): boolean {
  const dir = path.dirname(filePath);
  const tmp = filePath + "." + process.pid + "." + ++tmpCounter + ".tmp";
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
    return true;
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Best-effort cleanup of the temp file.
    }
    safeLog(log, "[" + label + "] failed to write " + filePath + ": " + errorMessage(err));
    return false;
  }
}

export function writeXhSuggestSchemaAtomic(
  schemaPath: string,
  schema: XhSuggestSchema,
  log?: (message: string) => void,
): boolean {
  return writeJsonFileAtomic(schemaPath, schema, log, "xh-suggest");
}

/** Read the raw values object from the user values file (missing/corrupt => {}). */
export function readRawXhUserValues(valuesPath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(valuesPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(valuesPath, "utf8"));
    if (isPlainRecord(parsed) && isPlainRecord(parsed.values)) return { ...parsed.values };
  } catch {
    // Ignore corrupt files; /suggest will start a fresh values object.
  }
  return {};
}

/** Stat a file's mtimeMs, or null when missing/unreadable. */
export function getFileMtimeMs(filePath: string): number | null {
  return statMtimeMs(filePath);
}
