import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
export function defaultConfig() {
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
export function resolveDefaultDataDir() {
    const fromEnv = process.env.ADAPTIVE_MEMORY_DIR || process.env.SUPERAGENT_DIR;
    if (fromEnv && fromEnv.trim())
        return resolve(fromEnv);
    const current = join(homedir(), ".superagent", "engine");
    if (!existsSync(current)) {
        // Keep using an existing legacy data dir after the SuperAgent rename.
        const legacy = join(homedir(), ".adaptive-memory", "engine");
        if (existsSync(legacy))
            return legacy;
    }
    return current;
}
function isPlainObject(v) {
    return typeof v === "object" && v !== null && !Array.isArray(v);
}
export function deepMerge(base, patch) {
    if (!patch)
        return structuredClone(base);
    const out = structuredClone(base);
    for (const [key, value] of Object.entries(patch)) {
        if (value === undefined || value === null)
            continue;
        const cur = out[key];
        if (isPlainObject(cur) && isPlainObject(value)) {
            // Pricing maps are replaced per key, merged shallowly at map level is fine here.
            out[key] = deepMerge(cur, value);
        }
        else {
            out[key] = value;
        }
    }
    return out;
}
/** Coerce arbitrary JSON config values back to the shape/types of the defaults. */
function sanitizeConfigValue(defaultValue, value) {
    if (Array.isArray(defaultValue)) {
        if (!Array.isArray(value))
            return structuredClone(defaultValue);
        if (defaultValue.length === 0 || defaultValue.every((v) => typeof v === "string")) {
            return value.filter((v) => typeof v === "string");
        }
        return structuredClone(value);
    }
    if (isPlainObject(defaultValue)) {
        if (Object.keys(defaultValue).length === 0) {
            // Free-form maps such as cacheOptimizer.pricing.
            return isPlainObject(value) ? structuredClone(value) : structuredClone(defaultValue);
        }
        const source = isPlainObject(value) ? value : {};
        const out = structuredClone(defaultValue);
        for (const key of Object.keys(out))
            out[key] = sanitizeConfigValue(out[key], source[key]);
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
function sanitizeConfig(cfg, defaults) {
    const out = sanitizeConfigValue(defaults, cfg);
    if (!["off", "audit", "safe", "custom", "plugin", "minimal"].includes(out.promptOptimizer.mode)) {
        out.promptOptimizer.mode = defaults.promptOptimizer.mode;
    }
    if (out.memoryInjection.taskSelection !== "focused" && out.memoryInjection.taskSelection !== "all") {
        out.memoryInjection.taskSelection = defaults.memoryInjection.taskSelection;
    }
    return out;
}
export function resolveConfig(options) {
    const defaults = defaultConfig();
    let cfg = structuredClone(defaults);
    const initialDataDir = options?.dataDir ? resolve(options.dataDir) : cfg.dataDir;
    const overrideCfgPath = options?.overrides && typeof options.overrides.configPath === "string"
        ? String(options.overrides.configPath)
        : "";
    const explicitConfigPath = options?.configPath || overrideCfgPath;
    const initialConfigPath = explicitConfigPath ? resolve(explicitConfigPath) : join(initialDataDir, "config.json");
    cfg.dataDir = initialDataDir;
    cfg.configPath = initialConfigPath;
    // 1) config file (defaults < file)
    if (cfg.configPath && existsSync(cfg.configPath)) {
        try {
            const raw = JSON.parse(readFileSync(cfg.configPath, "utf8"));
            if (isPlainObject(raw)) {
                // File contents must not redirect the data directory or config path.
                cfg = sanitizeConfig(deepMerge(cfg, raw), defaults);
            }
        }
        catch (err) {
            // A broken config must not take the harness down. Fall back to defaults and expose via debug log.
            if (process.env.ADAPTIVE_MEMORY_DEBUG)
                console.error("[adaptive-memory] config parse failed:", err);
        }
    }
    cfg.dataDir = initialDataDir;
    cfg.configPath = initialConfigPath;
    // 2) explicit caller overrides win over the file
    if (options?.overrides)
        cfg = sanitizeConfig(deepMerge(cfg, options.overrides), defaults);
    // dataDir/configPath are controlled by the caller, not by file contents.
    if (options?.dataDir)
        cfg.dataDir = initialDataDir;
    cfg.configPath = explicitConfigPath ? resolve(explicitConfigPath) : initialConfigPath;
    return cfg;
}
/** Pricing key lookup: exact "provider/model" first, then "provider/*". */
export function lookupPricing(pricing, providerID, modelID) {
    return pricing[`${providerID}/${modelID}`] ?? pricing[`${providerID}/*`];
}
