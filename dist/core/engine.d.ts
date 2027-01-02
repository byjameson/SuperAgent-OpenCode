import type { DeepPartial, EngineConfig } from "./config.ts";
import { ArchiveStore } from "./archive.ts";
import { type BudgetDecision } from "./budget.ts";
import { CheckpointManager } from "./checkpoint.ts";
import { computeCost, type CostBreakdown } from "./cost.ts";
import { Db } from "./db.ts";
import { EnvironmentTracker, type FileState, type RevalidationResult } from "./environment.ts";
import { MessageJournal } from "./journal.ts";
import { MemoryStore } from "./memory.ts";
import { MaintenanceService } from "./maintenance.ts";
import type { MemoryMutationResult } from "./memory-types.ts";
import { MetricsEngine, type MetricsFilter, type MetricsStats } from "./metrics.ts";
import { type PromptFinding, type PromptOptimizationResult } from "./prompt-optimizer.ts";
import { RetrievalEngine } from "./retrieval.ts";
import type { CompiledContextPlan, ContextMessageLike, JournalInput, JournalMessage, MemoryRecord, MemoryWriteInput, PendingInjection, SystemPartLike, TokenUsageLike } from "./types.ts";
import { VerificationEngine, type RepairOp, type RepairResult, type VerifyResult } from "./verification.ts";
export interface EngineOptions {
    dataDir?: string;
    configPath?: string;
    overrides?: DeepPartial<EngineConfig> | Record<string, unknown>;
    /** Explicit database filename; ":memory:" for tests. Defaults to <dataDir>/memory.db. */
    filename?: string;
    /** Apply configured retention caps when opening (default true); CLI prune/vacuum disable this. */
    autoMaintenance?: boolean;
    now?: () => number;
}
export interface TrustContext {
    actor: "model" | "user" | "system" | "tool" | "adapter";
    /** Project root used to resolve relative fileRefs and register their current hashes. */
    projectDir?: string;
}
export interface WriteMemoryResult {
    record: MemoryRecord;
    created: boolean;
    warnings: string[];
}
export interface CompileRequest {
    sessionId: string;
    projectId: string;
    branchId?: string;
    system: SystemPartLike[];
    messages: ContextMessageLike[];
    /** Journal pending messages that are not already present in `messages`. */
    pending?: PendingInjection[];
    modelLimitTokens?: number;
    taskText?: string;
    files?: string[];
    errorText?: string;
    taskId?: string;
    isArchived?: (messageId: string) => boolean;
    now?: number;
}
export interface CompileOutcome {
    plan: CompiledContextPlan;
    optimizedSystem: SystemPartLike[];
    promptOptimization: PromptOptimizationResult;
    memoryBlock: {
        text: string;
        tokens: number;
        versionHash: string;
        recordIds: string[];
        overflow: boolean;
    };
    budget: BudgetDecision;
    findings: PromptFinding[];
    memoryRecordCount: number;
}
export interface PendingForInjection {
    pending: PendingInjection[];
    /** Pending journal records that were already present in outgoing messages. */
    presentMessageIds: string[];
}
/**
 * Public facade of the independent memory core. Contains zero harness imports.
 */
export declare class MemoryEngine {
    readonly cfg: EngineConfig;
    readonly db: Db;
    readonly journal: MessageJournal;
    readonly archive: ArchiveStore;
    readonly memory: MemoryStore;
    readonly retrieval: RetrievalEngine;
    readonly environment: EnvironmentTracker;
    readonly verification: VerificationEngine;
    readonly checkpoints: CheckpointManager;
    readonly metrics: MetricsEngine;
    readonly maintenance: MaintenanceService;
    private readonly now;
    constructor(options?: EngineOptions);
    close(): void;
    backup(destination: string): void;
    journalMessage(input: JournalInput): {
        message: JournalMessage;
        duplicate: boolean;
    };
    /**
     * Returns accepted-but-not-yet-in-request messages that are missing from an
     * outgoing message list. `delivery: "queue"` messages stay in the host's own
     * inbox until the current work finishes; injecting them into an in-progress
     * request would violate OpenCode's queue semantics. Only steer (the default)
     * messages may be carried into the next provider request as a safety net.
     */
    pendingForInjection(sessionId: string, presentJournalIds: Iterable<string>): PendingForInjection;
    markInFlight(messageIds: string[], requestRef: string): number;
    markProviderAccepted(messageIds: string[]): number;
    markProcessed(messageIds: string[]): number;
    cancelMessage(messageId: string): boolean;
    /**
     * Trust sanitization for records written by the main model via tools:
     * a model cannot self-assign user/system/project trust or pin records unless
     * the claim is grounded in an original user message or original tool output.
     */
    private sanitizeWrite;
    /** Resolves relative file refs against the project directory and registers current file hashes. */
    private resolveAndTrackFileRefs;
    writeMemory(input: MemoryWriteInput, ctx?: TrustContext): WriteMemoryResult;
    applyMemoryOps(ops: Array<Record<string, unknown>>, context: {
        projectId: string;
        sessionId?: string | null;
        branchId?: string;
        actor: TrustContext["actor"];
        projectDir?: string;
    }): MemoryMutationResult[];
    compileContext(req: CompileRequest): CompileOutcome;
    private contextStateKey;
    private readContextState;
    private writeContextState;
    recordUsage(input: {
        sessionId?: string | null;
        projectId?: string | null;
        provider?: string | null;
        model?: string | null;
        usage: TokenUsageLike;
        kind?: string;
        data?: Record<string, unknown>;
    }): CostBreakdown;
    stats(filter?: MetricsFilter): MetricsStats;
    verify(projectId: string): VerifyResult;
    repair(projectId: string, ops: RepairOp[], actor?: "model" | "user" | "system" | "adapter" | "tool", sessionId?: string | null): RepairResult[];
    trackFile(projectId: string, path: string): FileState | undefined;
    revalidateEnvironment(projectId: string): RevalidationResult;
    /** Resolves the original source of a memory record (conversation message, tool output, or file). */
    getMemorySource(memoryId: string): {
        ref: string | null;
        kind: string;
        id: string | null;
        text: string;
        label: string;
    } | undefined;
}
export { computeCost };
