import type { Db } from "./db.ts";
import type { JournalInput, JournalMessage } from "./types.ts";
/**
 * Durable message journal. Every accepted user prompt is written here before
 * model delivery and is never deleted by memory optimization.
 *
 * The journal is idempotent by harness message id: hooks are allowed to run
 * more than once for the same admission, and the original content/order wins.
 */
export declare class MessageJournal {
    private readonly db;
    constructor(db: Db);
    ensureSession(sessionId: string, projectId: string, now: number): {
        branchId: string;
    };
    /**
     * Idempotently records an accepted user message. Returns the stored record and
     * whether it was a duplicate of an earlier admission.
     */
    journal(input: JournalInput): {
        message: JournalMessage;
        duplicate: boolean;
    };
    getMessage(messageId: string): JournalMessage | undefined;
    listMessages(sessionId: string): JournalMessage[];
    listProjectMessages(projectId: string, limit?: number): JournalMessage[];
    /**
     * Messages accepted but not yet confirmed as processed by the provider.
     * "notSentOnly" returns only records that have never entered a request.
     */
    pending(sessionId: string, opts?: {
        includeUncertain?: boolean;
    }): JournalMessage[];
    pendingCount(sessionId?: string): number;
    private transition;
    markInFlight(messageIds: string[], requestRef: string): number;
    markProviderAccepted(messageIds: string[]): number;
    markProcessed(messageIds: string[]): number;
    markFailed(messageIds: string[], error: string): number;
    markDeliveryUnknown(messageIds: string[], error: string): number;
    cancel(messageId: string): boolean;
    /** Explicit retry of a failed/uncertain message. Only ever called by user/agent decision, never automatically. */
    requeue(messageIds: string[]): number;
    /**
     * Crash/restart recovery: anything that was in flight before the process
     * stopped is uncertain, not successful and not deleted. It is marked
     * delivery_unknown so the user/agent can decide whether to retry.
     */
    recoverStaleInFlight(timeoutMs: number, now?: number): number;
    /** Records a delivery failure reported by the harness for the session's in-flight request. */
    failInFlightForSession(sessionId: string, error: string): number;
}
export declare function newRequestRef(): string;
