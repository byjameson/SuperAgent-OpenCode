import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ModelPricing, TaskSelectionMode } from "./types.ts";

export type PromptOptimizerMode = "off" | "audit" | "safe" | "custom" | "minimal" | "plugin";

export interface EngineConfig {
  enabled: boolean;
  /** Directory holding memory.db and optional config.json. */
  dataDir: string;
  /** Optional path to config.json. When empty, dataDir/config.json is used when present. */
  configPath: string;
  budgets: {
    minTokens: number;
    maxTokens: number;
    /** Budget used for simple tasks before complexity scaling. */
    defaultTokens: number;
    /** Fractions of model context window used as hard ceiling. */
    maxModelWindowRatio: number;
    reserveOutputTokens: number;
    safetyMarginRatio: number;
    /**
     * Keep the chosen budget tier sticky per session instead of re-scoring complexity on
     * every request. Flipping tiers changes which old messages are compressed/dropped,
     * which invalidates the provider prompt cache prefix (cache hit 98% -> 60% observed).
     * A sticky tier only grows when the previous compile was still over budget.
     */
    stickyTier: boolean;
  };
  memoryInjection: {
    enabled: boolean;
    maxTokens: number;
    maxRecords: number;
    minImportance: number;
    includeCategories: string[];
    /** Max task-relevant auto-retrieved records injected ahead of importance-ranked records (0 disables). */
    autoRetrieveLimit: number;
    /**
     * "focused" (default) injects the current task and records linked to it (taskId,
     * relatedIds, shared fileRefs) plus Goals, trusted guardrails and auto-retrieval
     * hits, instead of every open task. "all" restores the earlier full-list selection.
     */
    taskSelection: TaskSelectionMode;
    /**
     * In "focused" mode, when no current/related task is found, inject up to this many
     * highest-importance non-task records (facts, decisions, bugs, ...) so simple
     * sessions without task markers still get their durable memory. 0 disables.
     */
    focusedFallbackRecords: number;
    /**
     * When the adapter first sees a session that already has earlier user history and no
     * active task-like memory, inject a one-time hint asking the model to persist Goals /
     * In Progress from the existing conversation. The adapter still does not extract goals itself.
     */
    lateAttachBootstrap: boolean;
    /**
     * When a session has no structured memory yet, inject a one-time task-continuity
     * reminder after the first previous turn (so interrupted tasks can be persisted
     * as Goals/In Progress with task_id). Disable to never inject the empty-memory hint.
     */
    emptyMemoryOnboarding: boolean;
  };
  context: {
    keepRecentMessages: number;
    /** Keeping user messages verbatim by default is the safe choice: they are small compared to tool output. */
    keepAllUserMessages: boolean;
    compressOldToolOutputs: boolean;
    /** Compress old archived user-role `<background-result>` subagent results into archive notes. */
    compressOldBackgroundResults: boolean;
    /** Tool results more recent than this many messages are never compressed. */
    toolOutputRecentWindow: number;
    /**
     * Tool names whose outputs are explicit on-demand reads and are never compressed into
     * archive notes (kept verbatim until their protocol group is dropped). Default: ["history"].
     * Re-compressing a history retrieval result made the model retrieve the same content again
     * and again (retrieve -> recompress -> retrieve loop observed live). Set to [] to compress
     * every tool output uniformly.
     */
    protectedToolOutputs: string[];
    /** Max characters of an old tool output kept inline in compressed form. */
    compressedToolPreviewChars: number;
    /** Messages older than this may be dropped when over budget and archived. */
    dropOldAssistantAfterMessages: number;
    /**
     * Cache-stable mode batches compressions to this message-block size: the compression
     * boundary only moves every N messages, so old tool outputs are rewritten in batches
     * instead of one-by-one (which would invalidate the provider prefix cache each request).
     */
    cacheStableBatchMessages: number;
    /**
     * Fraction of the input budget left as headroom when archived groups are dropped in
     * cache-stable mode (default 0.2). The monotonic drop watermark only advances once the
     * request exceeds the budget again, so this headroom keeps the kept prompt prefix stable
     * across several requests instead of shifting the drop boundary every request (which
     * would invalidate the provider prompt-cache prefix). 0 disables headroom.
     */
    dropHeadroomRatio: number;
    /**
     * Skip OpenCode child (subagent/`task`) sessions entirely: no journaling, context
     * rewriting or memory injection there. Subagent sessions are short-lived and are the
     * main cost multiplier in long fan-out sessions (observed 5,470 requests / 158.8M
     * uncached input tokens from 23 children in 5h). Forked sessions with a parent are
     * treated as children too; set this to false to keep memory in forks.
     */
    skipChildSessions: boolean;
  };
  promptOptimizer: {
    mode: PromptOptimizerMode;
    /** Whole-source blocklist (source keys from system part metadata). Empty means nothing is removed in safe mode. */
    blockedSources: string[];
    /** Sources that are always kept in custom mode. */
    allowedSources: string[];
    /** Source key prefixes that are never removed (safety default). */
    protectedPrefixes: string[];
    /**
     * Optional regex patterns applied per system-prompt line in safe/custom modes; matching text is
     * removed while the rest of the system prompt stays (e.g. an unwanted "You are a PyTorch expert").
     * Invalid patterns are ignored. In minimal mode all system text is removed anyway.
     */
    stripPatterns: string[];
  };
  cacheOptimizer: {
    enabled: boolean;
    /** When true, the injected memory block changes only when memory content changes. */
    preserveStablePrefix: boolean;
    /** Pricing per "provider/model" or "provider/*". Missing entries yield unknown cost (never guessed). */
    pricing: Record<string, ModelPricing>;
  };
  verification: {
    maxRepairAttempts: number;
    checkStaleFiles: boolean;
    autoMarkStaleFiles: boolean;
  };
  queue: {
    inFlightTimeoutMs: number;
    maxRetries: number;
    recoverOnOpen: boolean;
    /** Inject accepted-but-not-yet-delivered journal messages into the outgoing request. */
    injectPending: boolean;
  };
  compaction: {
    /** When true, compaction is answered with deterministic structured-memory reconstruction and no summary LLM call. */
    replaceNative: boolean;
    /** Allow OpenCode's native compaction to proceed when reconstruction itself fails or is disabled. */
    fallbackEnabled: boolean;
    /** Proactively request host compaction when raw stored history grows beyond the thresholds (prevents the disabled-plugin 400 footgun). */
    proactive: boolean;
    /** Minimum newly archived messages since the last compaction before requesting proactive compaction. */
    proactiveMinArchivedMessages: number;
    /** Minimum newly archived raw characters since the last compaction before requesting proactive compaction. */
    proactiveMaxChars: number;
    /** Minimum time between proactive compaction requests for the same session. */
    proactiveCooldownMs: number;
  };
  environment: {
    trackToolFiles: boolean;
    verifyOnIdle: boolean;
    idleVerifyMinIntervalMs: number;
    maxFilesPerRevalidate: number;
  };
  retention: {
    archiveMessages: boolean;
    maxToolOutputBytes: number;
    /** Opt-in maintenance caps (0 = unlimited; archive stays lossless by default). Applied on open. */
    maxArchivedMessages: number;
    maxToolOutputs: number;
    maxMetricEvents: number;
    maxMetricAgeDays: number;
    /** Opt-in redaction of common secret/token patterns in archived messages/tool outputs and memory content. */
    redactSecrets: boolean;
    /** Optional extra regex patterns (global, replaced with [REDACTED]) applied when redactSecrets is true. */
    redactionPatterns: string[];
  };
  tools: {
    /** Max chars of a serialized memory tool response (memory, memory_search, history source/search). */
    maxResponseChars: number;
    /** Max chars of tool-output text returned by a single history retrieve (line slices still apply). */
    historyRetrieveMaxChars: number;
  };
  metrics: {
    enabled: boolean;
  };
  /** Claude Code adapter hooks: compaction steering, post-compact memory re-injection, and inline tool-output compression. */
  claude: {
    /** PreCompact hook stdout gives Claude's native compaction summary deterministic structured-memory instructions. */
    compactInstructions: boolean;
    /** SessionStart (source="compact") hook re-injects the project memory block after compaction. */
    injectMemoryOnCompact: boolean;
    /** PostToolUse hook replaces very large Bash/MCP/string tool outputs with an archive note (original stays in history). */
    compressToolOutputs: boolean;
    /** Inline tool-output character threshold above which Claude PostToolUse compresses to an archive note. */
    compressToolOutputChars: number;
  };
  /** Codex adapter hooks: post-compact memory re-injection and inline tool-output compression. */
  codex: {
    /** SessionStart (source="compact") hook re-injects the project memory block after compaction. */
    injectMemoryOnCompact: boolean;
    /** PostToolUse hook replaces very large tool outputs with an archive note via decision:block reason (original stays in history). */
    compressToolOutputs: boolean;
    /** Inline tool-output character threshold above which Codex PostToolUse compresses to an archive note. */
    compressToolOutputChars: number;
  };
  /** DeepSeek Harness adapter: inline tool-output compression via tools/post-execute. */
  dsh: {
    /** tools/post-execute listener replaces very large tool outputs with an archive note (original stays in history). */
    compressToolOutputs: boolean;
    /** Inline tool-output character threshold above which DSH compresses to an archive note. */
    compressToolOutputChars: number;
  };
  /** Repeated-loop guard across all adapters: non-destructive warnings appended to context/tool output. */
  loopGuard: {
    enabled: boolean;
    /** Identical tool calls with the same normalized input within the recent window before warning. */
    repeatedToolCalls: number;
    /** Consecutive identical assistant messages before warning (OpenCode context hook). */
    repeatedAssistantMessages: number;
    /** Number of recent tool-call/message signatures retained per session in the meta table. */
    windowSize: number;
  };
  debug: boolean;
  benchmark: {
    apiBudgetUsd: number;
  };
}

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends object ? (T[K] extends unknown[] ? T[K] : DeepPartial<T[K]>) : T[K];
};

export function defaultConfig(): EngineConfig {
  return {
    enabled: true,
    dataDir: resolveDefaultDataDir(),
    configPath: "",
    budgets: {
      minTokens: 4_000,
      maxTokens: 131_072,
      defaultTokens: 8_000,
      maxModelWindowRatio: 0.6,
      reserveOutputTokens: 4_000,
      safetyMarginRatio: 0.1,
      stickyTier: true,
    },
    memoryInjection: {
      enabled: true,
      maxTokens: 1_500,
      maxRecords: 40,
      minImportance: 0.2,
      includeCategories: [],
      autoRetrieveLimit: 8,
      taskSelection: "focused",
      focusedFallbackRecords: 5,
      lateAttachBootstrap: true,
      emptyMemoryOnboarding: true,
    },
    context: {
      // Token-saver defaults: keep the last 2 tool round-trips verbatim, compress older
      // archived tool outputs, and move the compression boundary in 4-message batches.
      keepRecentMessages: 4,
      keepAllUserMessages: true,
      compressOldToolOutputs: true,
      compressOldBackgroundResults: true,
      toolOutputRecentWindow: 1,
      protectedToolOutputs: ["history"],
      compressedToolPreviewChars: 200,
      dropOldAssistantAfterMessages: 8,
      cacheStableBatchMessages: 4,
      dropHeadroomRatio: 0.2,
      skipChildSessions: true,
    },
    promptOptimizer: {
      // Default "audit" preserves the host system prompt (OpenCode instructions, AGENTS.md,
      // skills, agent personas) and only reports findings. Set "plugin" to opt into the
      // compact, deterministic plugin-owned prompt for maximum prompt-cache/token savings;
      // "minimal" removes all system text.
      mode: "audit",
      blockedSources: [],
      allowedSources: [],
      protectedPrefixes: ["core/", "provider/", "protocol/", "tool/", "permission/", "policy/"],
      stripPatterns: [],
    },
    cacheOptimizer: {
      enabled: true,
      preserveStablePrefix: true,
      pricing: {},
    },
    verification: {
      maxRepairAttempts: 3,
      checkStaleFiles: true,
      autoMarkStaleFiles: true,
    },
    queue: {
      inFlightTimeoutMs: 5 * 60 * 1000,
      maxRetries: 3,
      recoverOnOpen: true,
      injectPending: true,
    },
    compaction: {
      replaceNative: true,
      fallbackEnabled: true,
      proactive: true,
      proactiveMinArchivedMessages: 120,
      proactiveMaxChars: 400_000,
      proactiveCooldownMs: 30_000,
    },
    environment: {
      trackToolFiles: true,
      verifyOnIdle: true,
      idleVerifyMinIntervalMs: 20_000,
      maxFilesPerRevalidate: 50,
    },
    retention: {
      archiveMessages: true,
      maxToolOutputBytes: 2_000_000,
      // Opt-in caps; 0 keeps the lossless archive and metrics unlimited (previous behavior).
      maxArchivedMessages: 0,
      maxToolOutputs: 0,
      maxMetricEvents: 0,
      maxMetricAgeDays: 0,
      redactSecrets: false,
      redactionPatterns: [],
    },
    tools: {
      // Configurable tool-output caps. Raising them (e.g. 16000/12000) lets a ~12 KB
      // archive retrieve complete in one call, but four archive-recall runs showed
      // higher prompt/peak tokens than the 8000/6000 defaults; keep the tighter
      // token-saver caps by default.
      maxResponseChars: 8_000,
      historyRetrieveMaxChars: 6_000,
    },
    metrics: {
      enabled: true,
    },
    claude: {
      compactInstructions: true,
      injectMemoryOnCompact: true,
      compressToolOutputs: true,
      compressToolOutputChars: 20_000,
    },
    codex: {
      injectMemoryOnCompact: true,
      compressToolOutputs: true,
      compressToolOutputChars: 20_000,
    },
    dsh: {
      compressToolOutputs: true,
      compressToolOutputChars: 20_000,
    },
    loopGuard: {
      enabled: true,
      repeatedToolCalls: 3,
      repeatedAssistantMessages: 3,
      windowSize: 20,
    },
    debug: false,
    benchmark: {
      apiBudgetUsd: 0,
    },
  };
}

export function resolveDefaultDataDir(): string {
  const fromEnv = process.env.ADAPTIVE_MEMORY_DIR || process.env.SUPERAGENT_DIR;
  if (fromEnv && fromEnv.trim()) return resolve(fromEnv);
  const current = join(homedir(), ".superagent", "engine");
  if (!existsSync(current)) {
    // Keep using an existing legacy data dir after the SuperAgent rename.
    const legacy = join(homedir(), ".adaptive-memory", "engine");
    if (existsSync(legacy)) return legacy;
  }
  return current;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function deepMerge<T>(base: T, patch: DeepPartial<T> | Record<string, unknown> | undefined): T {
  if (!patch) return structuredClone(base);
  const out: Record<string, unknown> = structuredClone(base) as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || value === null) continue;
    const cur = out[key];
    if (isPlainObject(cur) && isPlainObject(value)) {
      // Pricing maps are replaced per key, merged shallowly at map level is fine here.
      out[key] = deepMerge(cur as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

/** Coerce arbitrary JSON config values back to the shape/types of the defaults. */
function sanitizeConfigValue(defaultValue: unknown, value: unknown): unknown {
  if (Array.isArray(defaultValue)) {
    if (!Array.isArray(value)) return structuredClone(defaultValue);
    if (defaultValue.length === 0 || defaultValue.every((v) => typeof v === "string")) {
      return value.filter((v): v is string => typeof v === "string");
    }
    return structuredClone(value);
  }
  if (isPlainObject(defaultValue)) {
    if (Object.keys(defaultValue).length === 0) {
      // Free-form maps such as cacheOptimizer.pricing.
      return isPlainObject(value) ? structuredClone(value) : structuredClone(defaultValue);
    }
    const source = isPlainObject(value) ? value : {};
    const out = structuredClone(defaultValue) as Record<string, unknown>;
    for (const key of Object.keys(out)) out[key] = sanitizeConfigValue(out[key], source[key]);
    return out;
  }
  if (typeof defaultValue === "number") {
    return typeof value === "number" && Number.isFinite(value) ? value : defaultValue;
  }
  if (typeof defaultValue === "boolean") {
    return typeof value === "boolean" ? value : defaultValue;
  }
  if (typeof defaultValue === "string") {
    return typeof value === "string" ? value : defaultValue;
  }
  return value === undefined ? defaultValue : value;
}

function sanitizeConfig(cfg: EngineConfig, defaults: EngineConfig): EngineConfig {
  const out = sanitizeConfigValue(defaults, cfg) as EngineConfig;
  if (!["off", "audit", "safe", "custom", "plugin", "minimal"].includes(out.promptOptimizer.mode)) {
    out.promptOptimizer.mode = defaults.promptOptimizer.mode;
  }
  if (out.memoryInjection.taskSelection !== "focused" && out.memoryInjection.taskSelection !== "all") {
    out.memoryInjection.taskSelection = defaults.memoryInjection.taskSelection;
  }
  return out;
}

export function resolveConfig(options?: {
  overrides?: DeepPartial<EngineConfig> | Record<string, unknown>;
  configPath?: string;
  dataDir?: string;
}): EngineConfig {
  const defaults = defaultConfig();
  let cfg = structuredClone(defaults);
  const initialDataDir = options?.dataDir ? resolve(options.dataDir) : cfg.dataDir;
  const overrideCfgPath =
    options?.overrides && typeof (options.overrides as Record<string, unknown>).configPath === "string"
      ? String((options.overrides as Record<string, unknown>).configPath)
      : "";
  const explicitConfigPath = options?.configPath || overrideCfgPath;
  const initialConfigPath = explicitConfigPath ? resolve(explicitConfigPath) : join(initialDataDir, "config.json");
  cfg.dataDir = initialDataDir;
  cfg.configPath = initialConfigPath;

  // 1) config file (defaults < file)
  if (cfg.configPath && existsSync(cfg.configPath)) {
    try {
      const raw = JSON.parse(readFileSync(cfg.configPath, "utf8")) as unknown;
      if (isPlainObject(raw)) {
        // File contents must not redirect the data directory or config path.
        cfg = sanitizeConfig(deepMerge(cfg, raw), defaults);
      }
    } catch (err) {
      // A broken config must not take the harness down. Fall back to defaults and expose via debug log.
      if (process.env.ADAPTIVE_MEMORY_DEBUG) console.error("[adaptive-memory] config parse failed:", err);
    }
  }
  cfg.dataDir = initialDataDir;
  cfg.configPath = initialConfigPath;
  // 2) explicit caller overrides win over the file
  if (options?.overrides) cfg = sanitizeConfig(deepMerge(cfg, options.overrides), defaults);
  // dataDir/configPath are controlled by the caller, not by file contents.
  if (options?.dataDir) cfg.dataDir = initialDataDir;
  cfg.configPath = explicitConfigPath ? resolve(explicitConfigPath) : initialConfigPath;
  return cfg;
}

/** Pricing key lookup: exact "provider/model" first, then "provider/*". */
export function lookupPricing(pricing: Record<string, ModelPricing>, providerID: string, modelID: string): ModelPricing | undefined {
  return pricing[`${providerID}/${modelID}`] ?? pricing[`${providerID}/*`];
}
