import { DatabaseSync } from "node:sqlite";
export type SqlValue = null | number | bigint | string | Uint8Array;
/**
 * Thin synchronous SQLite wrapper around node:sqlite (works in Node >= 24 and
 * in OpenCode's Bun runtime, verified by the runtime probe).
 */
export declare class Db {
    readonly raw: DatabaseSync;
    readonly filename: string;
    private txDepth;
    private closed;
    constructor(filename: string);
    private migrate;
    exec(sql: string): void;
    run(sql: string, ...params: SqlValue[]): {
        changes: number;
        lastInsertRowid: number;
    };
    get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined;
    all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[];
    /** Runs fn in a transaction. Nested calls join the outer transaction. */
    tx<T>(fn: () => T): T;
    close(): void;
}
export declare function openDb(filename: string): Db;
