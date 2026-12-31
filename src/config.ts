import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { stripJsoncComments } from "./services/jsonc.js";
import type { EncryptionCipher } from "@tursodatabase/database-common";

export const GLOBAL_CONFIG_PATH = join(
  homedir(),
  ".config",
  "opencode",
  "opencode-cortex.jsonc"
);
export const DEFAULT_STORAGE_PATH = join(homedir(), ".opencode-cortex");
export const DEFAULT_EMBEDDING_MODEL = "Xenova/bge-base-zh-v1.5";
export const DEFAULT_EMBEDDING_DIMENSIONS = 768;
export const PROJECT_MARKER = ".opencode-cortex-project";

export interface CortexConfig {
  /** Directory holding the shared database, logs and model cache. */
  storagePath: string;
  /** Local transformers.js ONNX model id or local path. */
  embeddingModel: string;
  /** Disable remote HuggingFace fetches; load embedding weights strictly from local cache/path. */
  embeddingOffline: boolean;
  /** transformers.js ONNX dtype. The quantized weights are the default. */
  embeddingDtype: "fp32" | "fp16" | "q8" | "int8" | "uint8" | "q4" | "q4f16" | "bnb4";
  embeddingDimensions: number;
  /** Optional Turso database encryption. Disabled by default. */
  databaseEncryptionEnabled: boolean;
  /** 64-hex-character AES-256 key. Generated under storagePath when omitted. */
  databaseEncryptionKey?: string;
  databaseEncryptionCipher: EncryptionCipher;
  /** Cosine similarity at or above this value rejects an add as a duplicate. */
  dedupRejectThreshold: number;
  /** On a successful add, return up to dedupRelatedLimit entries at or above this similarity. */
  dedupRelatedThreshold: number;
  /** Maximum number of related entries returned after a successful add. */
  dedupRelatedLimit: number;
  /** Minimum relevance score [0, 1] required for memory_search hits. */
  searchMinScore: number;
  /** Extra regular expressions rejected in title/content/related_files/source_ref. */
  blockedPatterns: string[];
  dreaming: boolean;
  /** Capture extraction output to dry-run.jsonl instead of writing memories. */
  autoCaptureDryRun: boolean;
  /** Append redacted raw model output to debug-capture.jsonl for diagnosis. */
  debugCapture: boolean;
  /** Provider id used by automatic extraction when opencodeModel has no provider prefix. */
  opencodeProvider: string;
  /** Model ref used by automatic extraction; "inherit" follows the current session or host default. */
  opencodeModel: string;
  /** Reasoning variant for the extraction model (low/high/max where supported). */
  opencodeVariant?: string;
  /** Inject memory context on the first prompt of a session, or on every prompt. */
  injectOn: "first" | "always";
  /** Maximum number of titles in the injected directory. */
  injectMaxTitles: number;
  /** Automatic per-turn semantic recall appended to the current user message (preserves system prefix cache). */
  autoRecall: {
    enabled: boolean;
    maxItems: number;
    minScore: number;
    maxChars: number;
  };
  /** Graduated trust for AI-summarized + briefly confirmed memories. */
  tentative: {
    enabled: boolean;
    ttlDays: number;
    scorePenalty: number;
  };
  /** Model-facing memory_mutate tool policy. */
  toolMutate: {
    enabled: boolean;
    autoLearn: boolean;
    verifyEnabled: boolean;
  };
  autoExtract: {
    enabled: boolean;
    /** Minimum number of new user messages before calling the extraction model. */
    minNewMessages: number;
    /** Minimum combined characters of new user messages + final reply. */
    minInputChars: number;
    /** Per-session cooldown after a successful extraction attempt. */
    cooldownMinutes: number;
    /** Idle debounce delay (seconds) before running background extraction; canceled on new user prompt. */
    debounceSeconds: number;
    /** Legacy fixed cooldown after a transient failure; superseded by failureBackoffMinutes when set. */
    failureCooldownMinutes: number;
    /** Stepped failure backoff schedule in minutes, indexed by consecutive failures. */
    failureBackoffMinutes: number[];
    /** Enable optional second-pass LLM verification after extraction. */
    verifyEnabled: boolean;
    maxInputChars: number;
    maxAssistantChars: number;
    maxMessages: number;
    maxItems: number;
    timeoutMs: number;
  };
}

const DEFAULTS: CortexConfig = {
  storagePath: DEFAULT_STORAGE_PATH,
  embeddingModel: DEFAULT_EMBEDDING_MODEL,
  embeddingOffline: false,
  embeddingDtype: "q8",
  embeddingDimensions: DEFAULT_EMBEDDING_DIMENSIONS,
  databaseEncryptionEnabled: false,
  databaseEncryptionCipher: "aes256gcm",
  dedupRejectThreshold: 0.92,
  dedupRelatedThreshold: 0.75,
  dedupRelatedLimit: 3,
  searchMinScore: 0.35,
  blockedPatterns: [],
  dreaming: true,
  autoCaptureDryRun: false,
  debugCapture: false,
  opencodeProvider: "opencode-go",
  opencodeModel: "inherit",
  injectOn: "first",
  injectMaxTitles: 150,
  autoRecall: {
    enabled: true,
    maxItems: 3,
    minScore: 0.48,
    maxChars: 2400,
  },
  tentative: {
    enabled: true,
    ttlDays: 14,
    scorePenalty: 0.85,
  },
  toolMutate: {
    enabled: true,
    autoLearn: false,
    verifyEnabled: false,
  },
  autoExtract: {
    enabled: true,
    minNewMessages: 1,
    minInputChars: 30,
    cooldownMinutes: 0,
    debounceSeconds: 3,
    failureCooldownMinutes: 5,
    failureBackoffMinutes: [1, 2, 5],
    verifyEnabled: false,
    maxInputChars: 12000,
    maxAssistantChars: 4000,
    maxMessages: 40,
    maxItems: 3,
    timeoutMs: 60000,
  },
};

const DTYPES = new Set(["fp32", "fp16", "q8", "int8", "uint8", "q4", "q4f16", "bnb4"]);
const CIPHERS = new Set([
  "aes128gcm",
  "aes256gcm",
  "aegis256",
  "aegis256x2",
  "aegis128l",
  "aegis128x2",
  "aegis128x4",
]);

function readJsonc(path: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(stripJsoncComments(readFileSync(path, "utf-8")));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("顶层必须是 JSON 对象");
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    throw new Error(
      `无法读取配置 ${path}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

function stringField(raw: Record<string, unknown>, key: string, fallback: string): string {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`配置项 ${key} 必须是非空字符串`);
  }
  return value.trim();
}

function booleanField(raw: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new Error(`配置项 ${key} 必须是布尔值`);
  return value;
}

function numberField(raw: Record<string, unknown>, key: string, fallback: number): number {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`配置项 ${key} 必须是数字`);
  }
  return value;
}

function thresholdField(raw: Record<string, unknown>, key: string, fallback: number): number {
  const value = numberField(raw, key, fallback);
  if (value < 0 || value > 1) throw new Error(`配置项 ${key} 必须在 0 到 1 之间`);
  return value;
}

function objectField(
  raw: Record<string, unknown>,
  key: string
): Record<string, unknown> | undefined {
  const value = raw[key];
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`配置项 ${key} 必须是对象`);
  }
  return value as Record<string, unknown>;
}

function positiveInteger(value: number, key: string, allowZero = false): number {
  if (!Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
    throw new Error(`配置项 ${key} 必须是${allowZero ? "非负" : "正"}整数`);
  }
  return value;
}

function backoffArrayField(
  raw: Record<string, unknown>,
  key: string,
  fallback: number[]
): number[] {
  const value = raw[key];
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`配置项 ${key} 必须是非空数字数组`);
  }
  return value.map((item, index) => {
    if (typeof item !== "number" || !Number.isFinite(item) || item < 0) {
      throw new Error(`配置项 ${key}[${index}] 必须是非负数字`);
    }
    return item;
  });
}

/** Load global config, then apply the project config as overrides. */
export function loadConfig(directory: string): CortexConfig {
  const globalRaw = existsSync(GLOBAL_CONFIG_PATH) ? readJsonc(GLOBAL_CONFIG_PATH) : {};
  const projectPath = join(resolve(directory), ".opencode", "opencode-cortex.jsonc");
  const projectRaw = existsSync(projectPath) ? readJsonc(projectPath) : {};

  if (Object.prototype.hasOwnProperty.call(projectRaw, "databaseEncryptionKey")) {
    throw new Error(
      `项目配置 ${projectPath} 不能设置 databaseEncryptionKey，请放到全局配置 ${GLOBAL_CONFIG_PATH}`
    );
  }

  const raw = { ...globalRaw, ...projectRaw };
  const mergeSection = (key: string): Record<string, unknown> => ({
    ...(objectField(globalRaw, key) ?? {}),
    ...(objectField(projectRaw, key) ?? {}),
  });
  const autoRaw = mergeSection("autoExtract");
  const recallRaw = mergeSection("autoRecall");
  const tentativeRaw = mergeSection("tentative");
  const toolMutateRaw = mergeSection("toolMutate");
  const hasExplicitFailureCooldown = autoRaw.failureCooldownMinutes !== undefined;
  const legacyFailureCooldown = numberField(
    autoRaw,
    "failureCooldownMinutes",
    DEFAULTS.autoExtract.failureCooldownMinutes
  );
  const failureBackoffMinutes =
    autoRaw.failureBackoffMinutes !== undefined
      ? backoffArrayField(autoRaw, "failureBackoffMinutes", DEFAULTS.autoExtract.failureBackoffMinutes)
      : hasExplicitFailureCooldown
        ? [legacyFailureCooldown]
        : [...DEFAULTS.autoExtract.failureBackoffMinutes];

  const config: CortexConfig = {
    storagePath: expandHome(stringField(raw, "storagePath", DEFAULTS.storagePath)),
    embeddingModel: stringField(raw, "embeddingModel", DEFAULTS.embeddingModel),
    embeddingOffline: booleanField(raw, "embeddingOffline", DEFAULTS.embeddingOffline),
    embeddingDtype: stringField(raw, "embeddingDtype", DEFAULTS.embeddingDtype) as CortexConfig["embeddingDtype"],
    embeddingDimensions: numberField(
      raw,
      "embeddingDimensions",
      DEFAULTS.embeddingDimensions
    ),
    databaseEncryptionEnabled: booleanField(
      raw,
      "databaseEncryptionEnabled",
      DEFAULTS.databaseEncryptionEnabled
    ),
    databaseEncryptionCipher: stringField(
      raw,
      "databaseEncryptionCipher",
      DEFAULTS.databaseEncryptionCipher
    ) as CortexConfig["databaseEncryptionCipher"],
    dedupRejectThreshold: thresholdField(raw, "dedupRejectThreshold", DEFAULTS.dedupRejectThreshold),
    dedupRelatedThreshold: thresholdField(
      raw,
      "dedupRelatedThreshold",
      DEFAULTS.dedupRelatedThreshold
    ),
    dedupRelatedLimit: numberField(raw, "dedupRelatedLimit", DEFAULTS.dedupRelatedLimit),
    searchMinScore: thresholdField(raw, "searchMinScore", DEFAULTS.searchMinScore),
    blockedPatterns: Array.isArray(raw.blockedPatterns)
      ? raw.blockedPatterns.map((value, index) => {
          if (typeof value !== "string" || !value) {
            throw new Error(`配置项 blockedPatterns[${index}] 必须是非空字符串`);
          }
          return value;
        })
      : [],
    dreaming: booleanField(raw, "dreaming", DEFAULTS.dreaming),
    autoCaptureDryRun: booleanField(raw, "autoCaptureDryRun", DEFAULTS.autoCaptureDryRun),
    debugCapture: booleanField(raw, "debugCapture", DEFAULTS.debugCapture),
    opencodeProvider: stringField(raw, "opencodeProvider", DEFAULTS.opencodeProvider),
    opencodeModel: stringField(raw, "opencodeModel", DEFAULTS.opencodeModel),
    ...(typeof raw.opencodeVariant === "string" && raw.opencodeVariant.trim()
      ? { opencodeVariant: raw.opencodeVariant.trim() }
      : {}),
    injectOn: stringField(raw, "injectOn", DEFAULTS.injectOn) as CortexConfig["injectOn"],
    injectMaxTitles: numberField(raw, "injectMaxTitles", DEFAULTS.injectMaxTitles),
    autoRecall: {
      enabled: booleanField(recallRaw, "enabled", DEFAULTS.autoRecall.enabled),
      maxItems: numberField(recallRaw, "maxItems", DEFAULTS.autoRecall.maxItems),
      minScore: thresholdField(recallRaw, "minScore", DEFAULTS.autoRecall.minScore),
      maxChars: numberField(recallRaw, "maxChars", DEFAULTS.autoRecall.maxChars),
    },
    tentative: {
      enabled: booleanField(tentativeRaw, "enabled", DEFAULTS.tentative.enabled),
      ttlDays: numberField(tentativeRaw, "ttlDays", DEFAULTS.tentative.ttlDays),
      scorePenalty: thresholdField(tentativeRaw, "scorePenalty", DEFAULTS.tentative.scorePenalty),
    },
    toolMutate: {
      enabled: booleanField(toolMutateRaw, "enabled", DEFAULTS.toolMutate.enabled),
      autoLearn: booleanField(toolMutateRaw, "autoLearn", DEFAULTS.toolMutate.autoLearn),
      verifyEnabled: booleanField(
        toolMutateRaw,
        "verifyEnabled",
        DEFAULTS.toolMutate.verifyEnabled
      ),
    },
    autoExtract: {
      enabled: booleanField(autoRaw, "enabled", DEFAULTS.autoExtract.enabled),
      minNewMessages: numberField(
        autoRaw,
        "minNewMessages",
        DEFAULTS.autoExtract.minNewMessages
      ),
      minInputChars: numberField(autoRaw, "minInputChars", DEFAULTS.autoExtract.minInputChars),
      cooldownMinutes: numberField(
        autoRaw,
        "cooldownMinutes",
        DEFAULTS.autoExtract.cooldownMinutes
      ),
      debounceSeconds: numberField(
        autoRaw,
        "debounceSeconds",
        DEFAULTS.autoExtract.debounceSeconds
      ),
      failureCooldownMinutes: legacyFailureCooldown,
      failureBackoffMinutes,
      verifyEnabled: booleanField(
        autoRaw,
        "verifyEnabled",
        DEFAULTS.autoExtract.verifyEnabled
      ),
      maxInputChars: numberField(autoRaw, "maxInputChars", DEFAULTS.autoExtract.maxInputChars),
      maxAssistantChars: numberField(
        autoRaw,
        "maxAssistantChars",
        DEFAULTS.autoExtract.maxAssistantChars
      ),
      maxMessages: numberField(autoRaw, "maxMessages", DEFAULTS.autoExtract.maxMessages),
      maxItems: numberField(autoRaw, "maxItems", DEFAULTS.autoExtract.maxItems),
      timeoutMs: numberField(autoRaw, "timeoutMs", DEFAULTS.autoExtract.timeoutMs),
    },
    ...(typeof raw.databaseEncryptionKey === "string" && raw.databaseEncryptionKey.trim()
      ? { databaseEncryptionKey: raw.databaseEncryptionKey.trim() }
      : {}),
  };

  if (!DTYPES.has(config.embeddingDtype)) {
    throw new Error(
      `配置项 embeddingDtype 非法：${config.embeddingDtype}。可选 ${[...DTYPES].join(", ")}`
    );
  }
  if (!CIPHERS.has(config.databaseEncryptionCipher)) {
    throw new Error(`配置项 databaseEncryptionCipher 非法：${config.databaseEncryptionCipher}`);
  }
  if (!Number.isInteger(config.embeddingDimensions) || config.embeddingDimensions <= 0) {
    throw new Error("配置项 embeddingDimensions 必须是正整数");
  }
  if (!Number.isInteger(config.dedupRelatedLimit) || config.dedupRelatedLimit < 1) {
    throw new Error("dedupRelatedLimit 必须是正整数");
  }
  if (config.injectOn !== "first" && config.injectOn !== "always") {
    throw new Error("injectOn 必须是 first 或 always");
  }
  positiveInteger(config.injectMaxTitles, "injectMaxTitles");
  positiveInteger(config.autoRecall.maxItems, "autoRecall.maxItems");
  positiveInteger(config.autoRecall.maxChars, "autoRecall.maxChars");
  positiveInteger(config.tentative.ttlDays, "tentative.ttlDays");
  positiveInteger(config.autoExtract.minNewMessages, "autoExtract.minNewMessages");
  positiveInteger(config.autoExtract.minInputChars, "autoExtract.minInputChars", true);
  positiveInteger(config.autoExtract.cooldownMinutes, "autoExtract.cooldownMinutes", true);
  positiveInteger(config.autoExtract.debounceSeconds, "autoExtract.debounceSeconds", true);
  positiveInteger(
    config.autoExtract.failureCooldownMinutes,
    "autoExtract.failureCooldownMinutes",
    true
  );
  positiveInteger(config.autoExtract.maxInputChars, "autoExtract.maxInputChars");
  positiveInteger(config.autoExtract.maxAssistantChars, "autoExtract.maxAssistantChars");
  positiveInteger(config.autoExtract.maxMessages, "autoExtract.maxMessages");
  positiveInteger(config.autoExtract.maxItems, "autoExtract.maxItems");
  positiveInteger(config.autoExtract.timeoutMs, "autoExtract.timeoutMs");
  if (!config.opencodeModel.trim()) throw new Error("opencodeModel 不能为空");
  return config;
}
