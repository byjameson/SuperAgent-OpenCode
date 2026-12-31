import { computeCost } from "./cost.ts";
import type { CostBreakdown } from "./cost.ts";
import type { Db, SqlValue } from "./db.ts";
import type { ModelPricing, TokenUsageLike } from "./types.ts";

export interface RecordRequestInput {
  sessionId?: string | null;
  projectId?: string | null;
  provider?: string | null;
  model?: string | null;
  usage: TokenUsageLike;
  pricing?: ModelPricing;
  kind?: string;
  data?: Record<string, unknown>;
}

export interface MetricsFilter {
  sessionId?: string;
  projectId?: string;
}

export interface MetricsStats {
  requests: { count: number; inputTokens: number; outputTokens: number; reasoningTokens: number; cacheReadTokens: number; cacheWriteTokens: number; uncachedInputTokens: number; cacheHitRatio: number | null; costUsd: number | null; costKnownForRequests: number };
  events: Record<string, number>;
  pendingMessages?: number;
  messageStates?: Record<string, number>;
}

export class MetricsEngine {
  private readonly db: Db;
  private readonly now: () => number;
  enabled: boolean;

  constructor(db: Db, options?: { now?: () => number; enabled?: boolean }) {
    this.db = db;
    this.now = options?.now ?? (() => Date.now());
    this.enabled = options?.enabled !== false;
  }

  private where(filter: MetricsFilter): { sql: string; params: SqlValue[] } {
    const clauses: string[] = [];
    const params: SqlValue[] = [];
    if (filter.sessionId) {
      clauses.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.projectId) {
      clauses.push("project_id = ?");
      params.push(filter.projectId);
    }
    return { sql: clauses.length ? `AND ${clauses.join(" AND ")}` : "", params };
  }

  recordRequest(input: RecordRequestInput): CostBreakdown {
    const breakdown = computeCost(input.usage, input.pricing);
    if (!this.enabled) return breakdown;
    this.db.run(
      `INSERT INTO metric_events(ts, kind, session_id, project_id, provider, model, input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens, cost_usd, data_json)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      this.now(),
      input.kind ?? "request",
      input.sessionId ?? null,
      input.projectId ?? null,
      input.provider ?? null,
      input.model ?? null,
      breakdown.totalInputTokens,
      breakdown.outputTokens,
      breakdown.reasoningTokens,
      breakdown.cachedInputTokens,
      breakdown.cacheWriteTokens,
      breakdown.costUsd,
      JSON.stringify(input.data ?? {}),
    );
    return breakdown;
  }

  recordEvent(kind: string, opts?: { sessionId?: string | null; projectId?: string | null; data?: Record<string, unknown>; provider?: string | null; model?: string | null }): void {
    if (!this.enabled) return;
    this.db.run(
      "INSERT INTO metric_events(ts, kind, session_id, project_id, provider, model, data_json) VALUES(?, ?, ?, ?, ?, ?, ?)",
      this.now(),
      kind,
      opts?.sessionId ?? null,
      opts?.projectId ?? null,
      opts?.provider ?? null,
      opts?.model ?? null,
      JSON.stringify(opts?.data ?? {}),
    );
  }

  countEvents(kind: string, filter: MetricsFilter = {}): number {
    const w = this.where(filter);
    return this.db.get<{ c: number }>(`SELECT COUNT(*) c FROM metric_events WHERE kind = ? ${w.sql}`, kind, ...w.params)?.c ?? 0;
  }

  getStats(filter: MetricsFilter = {}): MetricsStats {
    const w = this.where(filter);
    const usageRow = this.db.get<{
      c: number;
      input: number;
      output: number;
      reasoning: number;
      cache_read: number;
      cache_write: number;
      cost: number | null;
      cost_count: number;
    }>(
      `SELECT COUNT(*) c, COALESCE(SUM(input_tokens),0) input, COALESCE(SUM(output_tokens),0) output, COALESCE(SUM(reasoning_tokens),0) reasoning,
              COALESCE(SUM(cache_read_tokens),0) cache_read, COALESCE(SUM(cache_write_tokens),0) cache_write, SUM(cost_usd) cost, COUNT(cost_usd) cost_count
       FROM metric_events WHERE kind IN ('request','compaction_request','title_request','generate_request') ${w.sql}`,
      ...w.params,
    )!;
    const rows = this.db.all<{ kind: string; c: number }>(
      `SELECT kind, COUNT(*) c FROM metric_events WHERE 1=1 ${w.sql} GROUP BY kind`,
      ...w.params,
    );
    const events: Record<string, number> = {};
    for (const r of rows) events[r.kind] = r.c;
    const input = usageRow.input;
    const cached = usageRow.cache_read;
    const writes = Math.min(Math.max(0, input - Math.min(input, cached)), usageRow.cache_write);
    const uncached = Math.max(0, input - Math.min(input, cached) - writes);
    return {
      requests: {
        count: usageRow.c,
        inputTokens: input,
        outputTokens: usageRow.output,
        reasoningTokens: usageRow.reasoning,
        cacheReadTokens: cached,
        cacheWriteTokens: writes,
        uncachedInputTokens: uncached,
        cacheHitRatio: input > 0 ? cached / input : null,
        costUsd: usageRow.cost_count > 0 ? Math.round((usageRow.cost ?? 0) * 1e8) / 1e8 : null,
        costKnownForRequests: usageRow.cost_count,
      },
      events,
    };
  }
}

export function formatMetricsReport(stats: MetricsStats): string {
  const r = stats.requests;
  const lines = [
    "# SuperAgent — Metrics",
    "",
    `- Requests recorded: ${r.count}`,
    `- Total input tokens: ${r.inputTokens}`,
    `  - Cached input: ${r.cacheReadTokens}`,
    `  - Cache write: ${r.cacheWriteTokens}`,
    `  - Uncached input: ${r.uncachedInputTokens}`,
    `- Output tokens: ${r.outputTokens} (reasoning: ${r.reasoningTokens})`,
    `- Cache hit ratio: ${r.cacheHitRatio === null ? "n/a" : (r.cacheHitRatio * 100).toFixed(1) + "%"}`,
    `- Estimated API cost (requests with known pricing): ${r.costUsd === null ? "n/a (no pricing configured)" : "$" + r.costUsd.toFixed(6)}`,
    `- Event counts: ${Object.entries(stats.events).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => `${k}=${v}`).join(", ") || "none"}`,
  ];
  return lines.join("\n");
}
