import type { EngineConfig } from "./config.ts";
import type { SystemPartLike } from "./types.ts";
export interface InstructionSource {
    key: string;
    text: string;
}
export interface PromptFinding {
    kind: "duplicate_text" | "irrelevant_persona" | "verbosity_directive" | "repeated_tool_explanation" | "blocked_source" | "stripped_text" | "minimal_system" | "plugin_system";
    sourceKey: string;
    partIndex: number;
    preview: string;
    estimatedTokens: number;
    confidence: "low" | "medium" | "high";
    reason: string;
    removed: boolean;
}
export interface PromptOptimizationResult {
    /** System parts to actually send (same array order; parts not removed are returned unchanged). */
    system: SystemPartLike[];
    findings: PromptFinding[];
    removedTokens: number;
    removedSources: string[];
    note: string;
}
/**
 * Compact, deterministic system prompt owned by the plugin. It is byte-identical across
 * requests and sessions so it can stay at the very start of the provider prompt prefix and
 * keep the prompt cache warm, replacing the host's much larger dynamic prompt.
 */
export declare const PLUGIN_SYSTEM_PROMPT: string;
/**
 * Source-aware system prompt analysis. It never regex-deletes arbitrary system
 * instructions: whole parts are removed only when their declared source key is
 * in the user's blocklist (and not protected/allowlisted). Everything else is
 * audit-only reporting.
 */
export declare function optimizeSystemPrompt(system: SystemPartLike[], taskText: string, config: EngineConfig): PromptOptimizationResult;
