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
export declare function defaultConfig(): EngineConfig;
export declare function resolveDefaultDataDir(): string;
export declare function deepMerge<T>(base: T, patch: DeepPartial<T> | Record<string, unknown> | undefined): T;
export declare function resolveConfig(options?: {
    overrides?: DeepPartial<EngineConfig> | Record<string, unknown>;
    configPath?: string;
    dataDir?: string;
}): EngineConfig;
/** Pricing key lookup: exact "provider/model" first, then "provider/*". */
export declare function lookupPricing(pricing: Record<string, ModelPricing>, providerID: string, modelID: string): ModelPricing | undefined;
