import type { SqlValue } from "./db.ts";
import { sha256 } from "./ids.ts";

export interface LoopGuardSettings {
  /** Detect repeated identical tool calls / assistant messages and add a non-destructive warning to the model context or tool result. */
  enabled: boolean;
  /** Number of identical tool calls within the recent window before a warning is emitted. */
  repeatedToolCalls: number;
  /** Number of identical consecutive assistant messages before a warning is emitted (OpenCode context hook). */
  repeatedAssistantMessages: number;
  /** Recent per-session signature window kept in the meta table. */
  windowSize: number;
}

export interface LoopGuardWarning {
  kind: "tool" | "assistant";
  count: number;
  label: string;
  text: string;
}

export interface LoopGuardDb {
  get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined;
  run(sql: string, ...params: SqlValue[]): unknown;
}

/** Deterministic JSON for tool inputs (object key order does not affect identity). */
export function stableStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  const walk = (v: unknown): string => {
    if (v === null || v === undefined) return "null";
    const t = typeof v;
    if (t === "string" || t === "number" || t === "boolean") return JSON.stringify(v) ?? String(v);
    if (t === "bigint") return JSON.stringify(String(v));
    if (t !== "object") return JSON.stringify(String(v)) ?? "\"\"";
    const obj = v as object;
    if (seen.has(obj)) return "\"[circular]\"";
    seen.add(obj);
    try {
      if (Array.isArray(v)) return `[${v.map((x) => walk(x)).join(",")}]`;
      const rec = v as Record<string, unknown>;
      return `{${Object.keys(rec).sort().map((k) => `${JSON.stringify(k)}:${walk(rec[k])}`).join(",")}}`;
    } finally {
      seen.delete(obj);
    }
  };
  return walk(value);
}

export function stableLoopSignature(tool: string, input: unknown): string {
  return `${String(tool || "tool").trim().toLowerCase()}|${sha256(stableStringify(input ?? null)).slice(0, 24)}`;
}

export function stableTextSignature(text: string): string {
  return sha256(String(text || "").replace(/\r\n/g, "\n").trim().replace(/[ \t]+/g, " ").toLowerCase()).slice(0, 24);
}

export function formatLoopGuardWarning(w: Omit<LoopGuardWarning, "text">): string {
  if (w.kind === "tool") {
    return `[SuperAgent loop guard] The tool "${w.label}" was called ${w.count} times with identical input in this session. Stop repeating the same call: check what failed, try a different approach, or report the blocker to the user.`;
  }
  return `[SuperAgent loop guard] The assistant repeated the same message ${w.count} times in this session. Stop repeating it: summarize the blocker, change approach, or ask the user for direction.`;
}

/** Find the most frequent signature at or above threshold in the trailing window. */
export function findRepeatedSignature(
  signatures: string[],
  threshold: number,
  windowSize: number,
): { signature: string; count: number } | null {
  const need = Math.max(2, Math.floor(Number(threshold) || 3));
  const window = signatures.slice(-Math.max(2, Math.floor(Number(windowSize) || 20)));
  const counts = new Map<string, number>();
  for (const sig of window) {
    if (!sig) continue;
    counts.set(sig, (counts.get(sig) ?? 0) + 1);
  }
  let best: { signature: string; count: number } | null = null;
  for (const [signature, count] of counts) {
    if (count >= need && (!best || count > best.count)) best = { signature, count };
  }
  return best;
}

/**
 * Persistent, DB-backed loop guard state. Codex/Claude hooks are separate CLI
 * processes, so counts must survive process boundaries; OpenCode/DSH share the
 * same SQLite meta table and get persistence across restarts for free.
 */
export class LoopGuardStore {
  private readonly db: LoopGuardDb;
  private readonly settings: LoopGuardSettings;

  constructor(db: LoopGuardDb, settings: LoopGuardSettings) {
    this.db = db;
    this.settings = settings;
  }

  private key(kind: "tool" | "assistant", sessionId: string): string {
    return `loop_guard:${kind}:${sessionId}`;
  }

  private record(kind: "tool" | "assistant", sessionId: string, signature: string, label: string): LoopGuardWarning | null {
    if (!this.settings.enabled || !sessionId || !signature) return null;
    const key = this.key(kind, sessionId);
    let list: string[] = [];
    try {
      const row = this.db.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", key);
      if (row?.value) {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed)) list = parsed.filter((x): x is string => typeof x === "string");
      }
    } catch {
      list = [];
    }
    const windowSize = Math.max(2, Math.floor(Number(this.settings.windowSize) || 20));
    list.push(signature);
    if (list.length > windowSize) list = list.slice(-windowSize);
    try {
      this.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)", key, JSON.stringify(list));
    } catch {
      // Loop guard is a best-effort hint; never break a tool call if meta storage fails.
      return null;
    }
    const need = Math.max(2, Math.floor(Number(kind === "tool" ? this.settings.repeatedToolCalls : this.settings.repeatedAssistantMessages) || 3));
    const count = list.filter((x) => x === signature).length;
    if (count < need) return null;
    return { kind, count, label, text: formatLoopGuardWarning({ kind, count, label }) };
  }

  recordToolCall(sessionId: string, tool: string, input: unknown): LoopGuardWarning | null {
    return this.record("tool", sessionId, stableLoopSignature(tool, input), String(tool || "tool").slice(0, 80));
  }

  recordAssistantMessage(sessionId: string, text: string): LoopGuardWarning | null {
    const preview = String(text || "").replace(/\s+/g, " ").trim().slice(0, 80);
    return this.record("assistant", sessionId, stableTextSignature(text), preview || "assistant message");
  }

  clear(sessionId: string): void {
    if (!sessionId) return;
    try {
      this.db.run("DELETE FROM meta WHERE key IN (?, ?)", this.key("tool", sessionId), this.key("assistant", sessionId));
    } catch {
      // ignore
    }
  }
}
