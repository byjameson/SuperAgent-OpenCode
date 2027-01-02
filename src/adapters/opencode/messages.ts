/**
 * Pure, OpenCode-runtime-free helpers for the OpenCode adapter: message
 * analysis, tool-output/text extraction, context plan application, memory block
 * injection and cumulative-usage delta tracking. Keeping these pure makes the
 * adapter's request rewriting unit-testable without starting a harness.
 */
import { compressedBackgroundResultText, compressedToolResultText, isProtectedToolResult } from "../../core/context.ts";
import { sha256 } from "../../core/ids.ts";
import { estimateJsonTokens, estimateTokens } from "../../core/token.ts";
import type {
  CompiledContextPlan,
  ContextMessageLike,
  EngineConfig,
  PendingInjection,
  TokenUsageLike,
} from "../../core/index.ts";

export interface OcPart {
  type: string;
  [key: string]: unknown;
}

/** Structural shape of a message passed to OpenCode's session `context` hook. */
export interface OcMessage {
  id?: string;
  role?: string;
  content?: unknown;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
}

export type AnalyzedKind = "user" | "assistant" | "tool" | "other";

export interface AnalyzedMessage extends ContextMessageLike {
  index: number;
  id: string;
  kind: AnalyzedKind;
  role: string;
  tokens: number;
  text: string;
  toolCallIds: string[];
  toolResultCallIds: string[];
  errorText?: string;
  archiveId?: string;
  protocolGroup?: string;
  original: OcMessage;
}

export function partsOf(message: OcMessage): OcPart[] {
  const content = message.content;
  if (Array.isArray(content)) {
    return content.filter((p): p is OcPart => !!p && typeof p === "object" && typeof (p as OcPart).type === "string");
  }
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (content && typeof content === "object" && typeof (content as OcPart).type === "string") return [content as OcPart];
  return [];
}

export function messageRole(message: OcMessage): string {
  return typeof message.role === "string" ? message.role : "user";
}

function stringifyValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function contentItemText(item: unknown): string {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  const obj = item as Record<string, unknown>;
  if (typeof obj.text === "string") return obj.text;
  if (typeof obj.content === "string") return obj.content;
  if (obj.type === "file" || obj.type === "image" || obj.type === "media") {
    return `[${String(obj.type)} ${String(obj.filename ?? obj.name ?? obj.uri ?? obj.url ?? "")}]`.trim();
  }
  return stringifyValue(item);
}

/**
 * Extracts the model-visible text of a `tool-result` part payload
 * (`{type: "text"|"json"|"error"|"content", value}`).
 */
export function extractResultValue(result: unknown): { text: string; isError: boolean } {
  if (result === null || result === undefined) return { text: "", isError: false };
  if (typeof result === "string") return { text: result, isError: false };
  if (typeof result !== "object") return { text: String(result), isError: false };
  const r = result as Record<string, unknown>;
  const type = typeof r.type === "string" ? r.type : "";
  const value = r.value;
  if (type === "error") {
    const v = value as Record<string, unknown> | undefined;
    const err = v && typeof v === "object" ? (v.error as Record<string, unknown> | undefined) : undefined;
    const message =
      (err && typeof err.message === "string" && err.message) ||
      (typeof v?.message === "string" ? (v.message as string) : "") ||
      (typeof value === "string" ? value : "") ||
      stringifyValue(value) ||
      "tool error";
    return { text: message, isError: true };
  }
  if (type === "text") {
    if (typeof value === "string") return { text: value, isError: false };
    if (Array.isArray(value)) return { text: value.map(contentItemText).filter(Boolean).join("\n"), isError: false };
    if (value && typeof value === "object" && typeof (value as Record<string, unknown>).text === "string") {
      return { text: String((value as Record<string, unknown>).text), isError: false };
    }
    return { text: stringifyValue(value), isError: false };
  }
  if (type === "json") {
    return { text: typeof value === "string" ? value : stringifyValue(value), isError: false };
  }
  if (type === "content") {
    return { text: Array.isArray(value) ? value.map(contentItemText).filter(Boolean).join("\n") : stringifyValue(value), isError: false };
  }
  return { text: stringifyValue(value ?? result), isError: false };
}

/** Extracts plain text from an OpenCode tool result object (`{output?, content?, metadata?}`). */
export function toolResultToText(result: unknown): string {
  if (result === null || result === undefined) return "";
  if (typeof result === "string") return result;
  if (typeof result !== "object") return String(result);
  const r = result as Record<string, unknown>;
  const output = r.output;
  if (typeof output === "string") return output;
  if (output && typeof output === "object") {
    const o = output as Record<string, unknown>;
    if (typeof o.content === "string") return o.content;
    if (typeof o.text === "string") return o.text;
  }
  const content = r.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const text = content.map(contentItemText).filter(Boolean).join("\n");
    if (text) return text;
  }
  if (output !== undefined) return stringifyValue(output);
  return stringifyValue(result);
}

/** Deterministic archive id for a tool call (session-scoped to avoid call-id reuse collisions). */
export function toolOutputArchiveId(sessionId: string, callId: string): string {
  return `out_${sha256(`${sessionId}|${callId}`).slice(0, 20)}`;
}

/** Synthetic user-role background/subagent results injected by the host. */
export function isBackgroundResultText(text: string): boolean {
  return /^\s*<background-result\b/i.test(text);
}

/** Deterministic archive id for the combined output of a multi-result tool message. */
export function combinedToolOutputArchiveId(sessionId: string, messageKey: string): string {
  return `outm_${sha256(`${sessionId}|msg|${messageKey}`).slice(0, 20)}`;
}

export function syntheticToolMessageId(callIds: string[], index: number): string {
  if (callIds.length > 0) return `tool:${callIds.join("+")}`;
  return `tool:idx_${index}`;
}

function messageText(parts: OcPart[]): string {
  return parts
    .map((p) => {
      if (p.type === "text" && typeof p.text === "string") return p.text;
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function partTokens(p: OcPart): number {
  if (p.type === "text") return estimateTokens(typeof p.text === "string" ? p.text : "");
  if (p.type === "reasoning") {
    const t = typeof p.text === "string" ? p.text : typeof p.reasoning === "string" ? p.reasoning : "";
    return estimateTokens(t);
  }
  if (p.type === "tool-call") {
    return estimateTokens(String(p.name ?? "")) + estimateJsonTokens(p.input ?? {});
  }
  if (p.type === "tool-result") {
    return estimateTokens(extractResultValue(p.result).text);
  }
  if (p.type === "media" || p.type === "file" || p.type === "image") return 200;
  return Math.min(2_000, estimateJsonTokens(p));
}

/**
 * Converts OpenCode request messages into the core's harness-independent
 * `ContextMessageLike` shape, tracking protocol groups so an assistant
 * tool-call message and its tool results are always dropped together.
 */
export function analyzeMessages(messages: OcMessage[], opts?: { sessionId?: string }): AnalyzedMessage[] {
  const out: AnalyzedMessage[] = [];
  let pendingGroup: string | undefined;
  const sessionId = opts?.sessionId;
  const callToolNames = new Map<string, string>();

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] ?? {};
    const role = messageRole(msg);
    const parts = partsOf(msg);
    const tokens = 4 + parts.reduce((sum, p) => sum + partTokens(p), 0);
    const realId = typeof msg.id === "string" && msg.id ? msg.id : undefined;

    if (role === "assistant") {
      const callIds = parts
        .filter((p) => p.type === "tool-call" && typeof p.id === "string" && p.id)
        .map((p) => String(p.id));
      for (const p of parts) {
        if (p.type !== "tool-call" || typeof p.id !== "string" || !p.id) continue;
        const name = typeof p.name === "string" ? p.name.trim() : "";
        if (name) callToolNames.set(p.id, name);
      }
      const id = realId ?? `assistant:${i}`;
      const hasToolCalls = callIds.length > 0;
      if (hasToolCalls) pendingGroup = `grp:${id}`;
      else pendingGroup = undefined;
      const text = messageText(parts);
      out.push({
        index: i,
        id,
        kind: "assistant",
        role,
        tokens,
        text,
        hasToolCalls,
        toolCallIds: callIds,
        toolResultCallIds: [],
        protocolGroup: hasToolCalls ? pendingGroup : undefined,
        original: msg,
      });
      continue;
    }

    if (role === "tool") {
      const resultParts = parts.filter((p) => p.type === "tool-result");
      const callIds = resultParts
        .filter((p) => typeof p.id === "string" && p.id)
        .map((p) => String(p.id));
      const id = syntheticToolMessageId(callIds, i);
      const texts: string[] = [];
      let errorText: string | undefined;
      for (const p of resultParts) {
        const res = extractResultValue(p.result);
        if (res.text) texts.push(res.text);
        if (res.isError && errorText === undefined) errorText = res.text.slice(0, 500);
      }
      const group = pendingGroup ?? `grp:${id}`;
      let archiveId: string | undefined;
      if (sessionId && callIds.length > 0) {
        archiveId = callIds.length === 1 ? toolOutputArchiveId(sessionId, callIds[0]) : combinedToolOutputArchiveId(sessionId, id);
      }
      const toolNames: string[] = [];
      for (const p of resultParts) {
        const pid = typeof p.id === "string" ? p.id : "";
        const name = (typeof p.name === "string" ? p.name.trim() : "") || (pid ? callToolNames.get(pid) ?? "" : "");
        if (name) toolNames.push(name);
      }
      const uniqueToolNames = [...new Set(toolNames)];
      out.push({
        index: i,
        id,
        kind: "tool",
        role,
        tokens,
        text: texts.join("\n"),
        isToolResult: true,
        toolNames: uniqueToolNames,
        toolCallIds: [],
        toolResultCallIds: callIds,
        errorText,
        archiveId,
        protocolGroup: group,
        original: msg,
      });
      continue;
    }

    pendingGroup = undefined;
    if (role === "user") {
      const id = realId ?? `user:${i}`;
      const text = messageText(parts);
      out.push({
        index: i,
        id,
        kind: "user",
        role,
        tokens,
        text,
        isBackgroundResult: isBackgroundResultText(text),
        toolCallIds: [],
        toolResultCallIds: [],
        original: msg,
      });
      continue;
    }

    const id = realId ?? `msg:${i}`;
    out.push({
      index: i,
      id,
      kind: "other",
      role,
      tokens,
      text: messageText(parts),
      toolCallIds: [],
      toolResultCallIds: [],
      original: msg,
    });
  }
  return out;
}

/**
 * Applies a compiled context plan to a copy of the request messages:
 *  - dropped messages are removed (whole protocol groups at a time)
 *  - compressed tool results keep their tool-result part structure and ids,
 *    only their payload is replaced by a short archive note so provider
 *    tool-call/tool-result protocol pairing stays intact.
 */
export function applyPlanToMessages(
  messages: OcMessage[],
  analyzed: AnalyzedMessage[],
  plan: CompiledContextPlan,
  cfg: EngineConfig,
): OcMessage[] {
  const drop = new Set(plan.dropMessageIds);
  const compress = new Set(plan.compressMessageIds);
  const out: OcMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const a = analyzed[i];
    if (!msg || !a) continue;
    if (drop.has(a.id)) continue;
    if (compress.has(a.id) && a.kind === "tool" && a.archiveId && !isProtectedToolResult(a.toolNames, cfg)) {
      const note = compressedToolResultText(a.text, a.archiveId, a.tokens, cfg);
      const parts = partsOf(msg).map((p) => (p.type === "tool-result" ? { ...p, result: { type: "text", value: note } } : p));
      out.push({ ...msg, content: parts });
      continue;
    }
    if (compress.has(a.id) && a.kind === "user" && a.isBackgroundResult) {
      const note = compressedBackgroundResultText(a.text, a.id, a.tokens, cfg);
      out.push({ ...msg, content: [{ type: "text", text: note }] });
      continue;
    }
    out.push(msg);
  }
  return out;
}

export function pendingToOcMessages(pending: PendingInjection[]): OcMessage[] {
  return pending.map((p) => ({
    id: p.messageId,
    role: "user",
    content: [{ type: "text", text: p.content }],
  }));
}

/**
 * Appends `text` as an extra text part on the last user message. The memory
 * block is injected here (not into the system prompt) so the system prompt and
 * older history stay byte-stable for provider prompt caching.
 */
/**
 * Legacy helper: appends text as an extra part of the last user message. The adapter
 * now sends the memory block as a trailing user-role message instead (see
 * `buildMemoryInjectionText` usage in index.ts) so the real user message stays
 * byte-identical across requests and the prefix cache stays warm. Kept exported for
 * callers/tests that explicitly want in-place appending.
 */
export function appendTextToLastUserMessage(messages: OcMessage[], text: string): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    if (typeof m.content === "string") {
      messages[i] = { ...m, content: [{ type: "text", text: m.content }, { type: "text", text }] };
      return true;
    }
    const parts = partsOf(m);
    messages[i] = { ...m, content: [...parts, { type: "text", text }] };
    return true;
  }
  return false;
}

export const MEMORY_USAGE_HINT =
  "Keep `memory` current (update/merge, never duplicate; maintain Goals/Subgoals and task progress; supersede/invalidate/archive obsolete, contradictory, or nonsense records instead of keeping them active). If a task is interrupted/paused, keep it as `In Progress` with its `task_id` so it can be resumed later. Use `memory_search` for records not shown, and `history` for original messages/archived tool output.";

export const LATE_ATTACH_BOOTSTRAP_HINT =
  "Late-attach bootstrap (one time): this session already had earlier conversation history before memory tracking started and has no Goals/In Progress memory yet. Review the existing conversation (use history search/retrieve if details are needed) and save the current goal(s) as category:\"Goals\", the active task as category:\"In Progress\" with task_id, and durable constraints/decisions via the memory tool. Do not redo completed work or duplicate existing memory.";

export const EMPTY_MEMORY_ONBOARDING_HINT =
  "Task continuity (one time): no structured memory exists yet for this session. If a task is ongoing, persist the current `Goals` and active task as `In Progress` with a stable `task_id` via the memory tool. When the user interrupts or switches tasks, keep the paused task as `In Progress` with its `task_id` so it can be resumed later (use `history` if earlier details were archived).";

export function buildMemoryInjectionText(blockText: string, extraInstruction?: string): string {
  const extra = extraInstruction && extraInstruction.trim() ? `\n${extraInstruction.trim()}` : "";
  return `<adaptive-memory>\n${blockText}\n${MEMORY_USAGE_HINT}${extra}\n</adaptive-memory>`;
}

/** Extracts candidate file paths from a tool call input (best-effort, bounded). */
export function extractFilePathsFromInput(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const obj = input as Record<string, unknown>;
  const out: string[] = [];
  const push = (v: unknown) => {
    if (typeof v === "string" && v.trim()) out.push(v.trim());
    else if (Array.isArray(v)) {
      for (const item of v) {
        if (typeof item === "string" && item.trim()) out.push(item.trim());
        else if (item && typeof item === "object") {
          const rec = item as Record<string, unknown>;
          for (const key of ["path", "filePath", "file", "file_path", "absolutePath"]) {
            if (typeof rec[key] === "string" && (rec[key] as string).trim()) {
              out.push((rec[key] as string).trim());
              break;
            }
          }
        }
      }
    }
  };
  for (const key of ["filePath", "filepath", "file_path", "path", "file", "filename", "target"]) push(obj[key]);
  for (const key of ["files", "paths", "filePaths", "file_paths"]) push(obj[key]);
  return [...new Set(out)].slice(0, 5);
}

export interface CumulativeUsage {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

const ZERO_USAGE: CumulativeUsage = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export function normalizeCumulativeUsage(raw: { tokens?: unknown; cost?: unknown } | undefined): CumulativeUsage {
  const tokens = (raw?.tokens ?? {}) as Record<string, unknown>;
  const cache = (tokens.cache ?? {}) as Record<string, unknown>;
  return {
    input: num(tokens.input),
    output: num(tokens.output),
    reasoning: num(tokens.reasoning),
    cacheRead: num(cache.read),
    cacheWrite: num(cache.write),
    cost: num(raw?.cost),
  };
}

export interface UsageDelta {
  usage: TokenUsageLike;
  costDelta: number;
  changed: boolean;
  cumulative: CumulativeUsage;
}

/**
 * OpenCode's `session.usage.updated` payload is cumulative per session. This
 * tracker turns it into per-request deltas so each model call is recorded once.
 */
export class CumulativeUsageTracker {
  private readonly sessions = new Map<string, CumulativeUsage>();

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** Restores the cumulative baseline persisted by an earlier plugin process (avoids double counting across restarts). */
  seed(sessionId: string, cumulative: CumulativeUsage): void {
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, { ...cumulative });
  }

  update(sessionId: string, raw: { tokens?: unknown; cost?: unknown } | undefined): UsageDelta {
    const cur = normalizeCumulativeUsage(raw);
    let prev = this.sessions.get(sessionId) ?? ZERO_USAGE;
    // A decrease in any cumulative bucket means the session usage was reset: treat the new value as a fresh delta from zero.
    if (
      cur.input < prev.input ||
      cur.output < prev.output ||
      cur.reasoning < prev.reasoning ||
      cur.cacheRead < prev.cacheRead ||
      cur.cacheWrite < prev.cacheWrite ||
      cur.cost < prev.cost
    ) {
      prev = ZERO_USAGE;
    }
    const delta: CumulativeUsage = {
      input: Math.max(0, cur.input - prev.input),
      output: Math.max(0, cur.output - prev.output),
      reasoning: Math.max(0, cur.reasoning - prev.reasoning),
      cacheRead: Math.max(0, cur.cacheRead - prev.cacheRead),
      cacheWrite: Math.max(0, cur.cacheWrite - prev.cacheWrite),
      cost: Math.max(0, cur.cost - prev.cost),
    };
    this.sessions.set(sessionId, cur);
    // OpenCode reports `tokens.input` as fresh (uncached) input and cache.read / cache.write as
    // separate buckets. The engine's accounting convention (docs/ARCHITECTURE.md) is that
    // usage.input is TOTAL prompt tokens with cacheRead/cacheWrite as subsets of it, so the
    // buckets are added here to keep cost and cache-hit math correct.
    const usage: TokenUsageLike = {
      input: delta.input + delta.cacheRead + delta.cacheWrite,
      output: delta.output,
      reasoning: delta.reasoning,
      cacheRead: delta.cacheRead,
      cacheWrite: delta.cacheWrite,
    };
    const changed =
      delta.input + delta.output + delta.reasoning + delta.cacheRead + delta.cacheWrite > 0 || delta.cost > 0;
    return { usage, costDelta: delta.cost, changed, cumulative: cur };
  }

  reset(sessionId?: string): void {
    if (sessionId) this.sessions.delete(sessionId);
    else this.sessions.clear();
  }
}
