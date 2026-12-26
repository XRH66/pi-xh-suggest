// extensionSettings.ts
// 扩展设置的公共实现：pi-orchestrator、xh-resilience、xh-suggest 各带一份，内容必须一致
// （tools/gateway/sharedCopies.test.mjs 会检查）。各扩展自己的 xhConfig.ts 只写“有哪些设置项”。
//
// 约定：
// - <piAgentRoot>/xh-config/<扩展名>.json         用户改过的值，由网关写；扩展只读
// - <piAgentRoot>/xh-config/<扩展名>.schema.json  设置项说明和当前生效值，由扩展写，界面据此显示
// - 取值顺序：用户设置 > 旧配置（如果有）> 环境变量 > 默认值
// - 某一项无效只跳过那一项；文件没有或写坏了就当没设置过，写一条日志，不报错

import * as fs from "node:fs";
import * as path from "node:path";

export type SettingValue = number | boolean | string;
export type SettingSource = "file" | "env" | "default";
type Env = Record<string, string | undefined>;
type Log = (message: string) => void;

export interface SettingOption {
  value: string;
  label: string;
}

/** 写进 schema 文件、界面看得到的部分。 */
export interface SettingItem {
  key: string;
  label: string;
  help: string;
  type: "number" | "boolean" | "enum" | "model";
  default: SettingValue;
  min?: number;
  max?: number;
  step?: number;
  options?: SettingOption[];
  applies: "next_turn" | "restart";
}

/** 设置项的完整定义；多出来的几项只在扩展内部用。 */
export interface SettingDefinition extends SettingItem {
  integer?: boolean;
  env?: string;
  /** 环境变量的单位或写法与设置项不同时才需要；返回 undefined 表示无效。 */
  parseEnv?: (raw: string) => SettingValue | undefined;
  /** 有效值再收一次口，例如把 1 当成 2。 */
  normalize?: (value: SettingValue) => SettingValue;
}

export interface SettingsDefinition {
  extension: string;
  title: string;
  description: string;
  items: readonly SettingDefinition[];
}

export interface EffectiveSetting {
  value: SettingValue;
  source: SettingSource;
}

export interface ResolvedSettings<V> {
  values: V;
  effective: Record<keyof V, EffectiveSetting>;
  mtimeMs: number | null;
}

export function isPlainRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** 读 JSON 文件；带 BOM 也能读。文件没有或内容坏了会抛错。 */
export function readJsonFile(filePath: string): unknown {
  return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\ufeff/, ""));
}

let tmpCounter = 0;

/** 先写临时文件再改名。不抛错；没写成返回 false 并写日志。 */
export function writeJsonFileAtomic(filePath: string, data: unknown, log: Log, label: string): boolean {
  const tmp = `${filePath}.${process.pid}.${++tmpCounter}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
    return true;
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    log(`[${label}] 写文件失败 ${filePath}：${errorMessage(err)}`);
    return false;
  }
}

export function settingsPaths(piAgentRoot: string, extension: string): { valuesPath: string; schemaPath: string } {
  const dir = path.join(piAgentRoot, "xh-config");
  return { valuesPath: path.join(dir, `${extension}.json`), schemaPath: path.join(dir, `${extension}.schema.json`) };
}

/** 有效返回 null，否则返回原因。 */
export function validateSetting(item: SettingDefinition, value: unknown): string | null {
  if (item.type === "boolean") return typeof value === "boolean" ? null : "必须是 true 或 false";
  if (item.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return "必须是数字";
    if (item.min !== undefined && value < item.min) return `不能小于 ${item.min}`;
    if (item.max !== undefined && value > item.max) return `不能大于 ${item.max}`;
    if (item.integer && !Number.isInteger(value)) return "必须是整数";
    return null;
  }
  if (typeof value !== "string") return "必须是字符串";
  if (item.type === "enum") return item.options?.some((option) => option.value === value) ? null : "不在可选项里";
  // model：空字符串表示不指定；指定的模型不存在时由使用方跳过，不在这里拦。
  return value === "" || /^[^/]+\/.+$/.test(value) ? null : "格式应为 provider/modelId";
}

/** 当前能用的模型，做成下拉选项；`first` 是排在最前面、值为空的那一项。读不到模型时只有这一项。 */
export function modelOptionsFromRegistry(registry: unknown, first: SettingOption): SettingOption[] {
  const options: SettingOption[] = [{ ...first }];
  try {
    const available = (registry as { getAvailable?: () => unknown } | null | undefined)?.getAvailable?.();
    if (!Array.isArray(available)) return options;
    const seen = new Set<string>([first.value]);
    for (const raw of available) {
      if (!isPlainRecord(raw)) continue;
      const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
      const id = [raw.id, raw.modelId].find((value) => typeof value === "string" && value.trim() !== "")?.trim() ?? "";
      const value = provider + "/" + id;
      if (provider === "" || id === "" || seen.has(value)) continue;
      seen.add(value);
      const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : id;
      options.push({ value, label: name === id ? value : name + "（" + value + "）" });
    }
  } catch {
    // 模型列表读不到，只给第一项。
  }
  return options;
}

function parseEnvValue(item: SettingDefinition, raw: string): SettingValue | undefined {
  if (item.parseEnv) return item.parseEnv(raw);
  if (item.type === "number") return Number.isFinite(Number(raw)) ? Number(raw) : undefined;
  if (item.type === "model" || item.type === "enum") return raw;
  if (/^(1|true|on|yes)$/i.test(raw)) return true;
  if (/^(0|false|off|no)$/i.test(raw)) return false;
  return undefined;
}

function readUserValues(valuesPath: string, log: Log, label: string): Record<string, unknown> {
  if (!fs.existsSync(valuesPath)) return {};
  try {
    const parsed = readJsonFile(valuesPath);
    if (isPlainRecord(parsed) && parsed.values === undefined) return {};
    if (isPlainRecord(parsed) && isPlainRecord(parsed.values)) return parsed.values;
    log(`[${label}] 设置文件格式不对，按没有设置过处理：${valuesPath}`);
  } catch {
    log(`[${label}] 设置文件损坏或读不了，按没有设置过处理：${valuesPath}`);
  }
  return {};
}

export interface ResolveOptions {
  /** null 表示不读写任何文件，只用环境变量和默认值。 */
  piAgentRoot: string | null;
  env?: Env;
  log?: Log;
  /** 旧版配置文件里的值；没有返回 undefined。 */
  legacyValue?: (key: string) => unknown;
}

export function resolveSettings<V>(definition: SettingsDefinition, options: ResolveOptions): ResolvedSettings<V> {
  const label = definition.extension;
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  let mtimeMs: number | null = null;
  let userValues: Record<string, unknown> = {};
  if (options.piAgentRoot !== null) {
    const { valuesPath } = settingsPaths(options.piAgentRoot, label);
    mtimeMs = fileMtime(valuesPath);
    userValues = readUserValues(valuesPath, log, label);
  }

  const values: Record<string, SettingValue> = {};
  const effective: Record<string, EffectiveSetting> = {};
  for (const item of definition.items) {
    const envRaw = item.env === undefined ? "" : (env[item.env] ?? "").trim();
    const candidates: Array<{ from: string; source: SettingSource; value: unknown }> = [
      { from: "用户设置", source: "file", value: Object.hasOwn(userValues, item.key) ? userValues[item.key] : undefined },
      { from: "旧配置文件", source: "file", value: options.legacyValue?.(item.key) },
      { from: `环境变量 ${item.env}`, source: "env", value: envRaw === "" ? undefined : (parseEnvValue(item, envRaw) ?? null) },
    ];
    let picked: EffectiveSetting = { value: item.default, source: "default" };
    for (const { from, source, value } of candidates) {
      if (value === undefined) continue;
      const problem = validateSetting(item, value);
      if (problem === null) {
        picked = { value: value as SettingValue, source };
        break;
      }
      log(`[${label}] ${from}里的 ${item.key} 无效，已忽略：${problem}`);
    }
    if (item.normalize) picked = { ...picked, value: item.normalize(picked.value) };
    values[item.key] = picked.value;
    effective[item.key] = picked;
  }
  return { values: values as V, effective: effective as Record<keyof V, EffectiveSetting>, mtimeMs };
}

export function buildSettingsSchema<V>(definition: SettingsDefinition, resolved: ResolvedSettings<V>, writtenAt: number) {
  return {
    extension: definition.extension,
    title: definition.title,
    description: definition.description,
    version: 1,
    items: definition.items.map(({ integer: _i, env: _e, parseEnv: _p, normalize: _n, ...item }): SettingItem => item),
    effective: resolved.effective,
    writtenAt,
  };
}

function fileMtime(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

export interface SettingsStore<V> {
  /** 当前生效的值。 */
  readonly values: V;
  readonly effective: Record<keyof V, EffectiveSetting>;
  /** 重新读一遍并更新 schema 文件。 */
  load(): void;
  /** 设置文件改过才重读；返回有没有重读。 */
  refresh(): boolean;
}

/** 建好就读一次并写出 schema 文件。`definition` 可以是函数，用于选项会变的设置（例如可用模型）。 */
export function createSettingsStore<V>(
  definition: SettingsDefinition | (() => SettingsDefinition),
  options: ResolveOptions & { now?: () => number },
): SettingsStore<V> {
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  let current: ResolvedSettings<V>;

  function load(): void {
    const def = typeof definition === "function" ? definition() : definition;
    current = resolveSettings<V>(def, options);
    if (options.piAgentRoot === null) return;
    writeJsonFileAtomic(settingsPaths(options.piAgentRoot, def.extension).schemaPath, buildSettingsSchema(def, current, now()), log, def.extension);
  }

  load();
  return {
    get values() { return current.values; },
    get effective() { return current.effective; },
    load,
    refresh() {
      if (options.piAgentRoot === null) return false;
      const { extension } = typeof definition === "function" ? definition() : definition;
      if (fileMtime(settingsPaths(options.piAgentRoot, extension).valuesPath) === current.mtimeMs) return false;
      load();
      return true;
    },
  };
}
