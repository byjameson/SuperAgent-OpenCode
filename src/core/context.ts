import type { EngineConfig } from "./config.ts";
import { estimateTokens } from "./token.ts";
import type {
  CompiledContextPlan,
  ContextMessageLike,
  PendingInjection,
} from "./types.ts";

export interface CompileContextInput {
  sessionId: string;
  projectId: string;
  system: Array<{ text: string }>;
  messages: ContextMessageLike[];
  memoryBlock: { text: string; tokens: number; versionHash: string };
  /** Pending accepted user messages that are NOT already in `messages`. */
  pending: PendingInjection[];
  budgetTokens: number;
  budgetReason: string;
  config: EngineConfig;
  removedSystemTokens: number;
  removedSystemSources: string[];
  /** Coverage check: can this dropped message be recovered from the archive? */
  isArchived?: (messageId: string) => boolean;
  /**
   * Message ids that were already compressed on an earlier request of this session.
   * Compression must be monotonic: un-compressing an old message rewrites the prompt
   * prefix and invalidates the provider prompt cache for every following request.
   */
  stickyCompressedIds?: readonly string[];
  /**
   * Id of the newest message dropped on an earlier request of this session. Previously dropped
   * archived groups stay dropped while the request fits, keeping the kept prompt prefix stable
   * so the provider prompt cache keeps hitting between drop batches.
   */
  stickyDropWatermarkId?: string;
  notes?: string[];
  now?: number;
}

function compressBackgroundResultNote(preview: string, messageId: string, originalTokens: number, config: EngineConfig): string {
  const maxChars = config.context.compressedToolPreviewChars;
  const snippet = preview.replace(/\s+/g, " ").trim().slice(0, maxChars);
  return `[background/subagent result archived as message:${messageId} (~${originalTokens} tokens; original kept losslessly). Do not re-run the subagent just to re-read it — use history action:"retrieve" ref:"message:${messageId}" if details are needed. Preview: ${snippet}${preview.length > maxChars ? "…" : ""}]`;
}

function compressToolNote(preview: string, archiveId: string, originalTokens: number, config: EngineConfig): string {
  const maxChars = config.context.compressedToolPreviewChars;
  const clipped = preview.replace(/\s+/g, " ").trim().slice(0, maxChars);
  return `[tool output archived as ${archiveId}; ≈${originalTokens} tokens removed. Original is unchanged and stored losslessly — do not re-read the file or re-run the command for this output unless the source changed; use history action:"retrieve" ref:"tool:${archiveId}" only if you need details. Preview: ${clipped}${preview.length > maxChars ? "…" : ""}]`;
}

/**
 * True when a tool result came from a tool listed in `context.protectedToolOutputs`
 * (default: ["history"]). These results are explicit on-demand archive reads; rewriting
 * them into archive notes causes the model to retrieve the same content again (observed
 * live as a retrieve -> recompress -> retrieve loop). They stay verbatim until their
 * protocol group is dropped by the normal budget watermark.
 */
export function isProtectedToolName(toolName: string, protectedTools: readonly string[]): boolean {
  if (!toolName || protectedTools.length === 0) return false;
  const protectedSet = new Set(protectedTools.map((n) => String(n).trim().toLowerCase()).filter(Boolean));
  if (protectedSet.size === 0) return false;
  const lower = toolName.trim().toLowerCase();
  if (protectedSet.has(lower)) return true;
  // MCP hosts prefix tool names like `mcp__<server>__history`; match the leaf name too.
  const parts = lower.split("__");
  if (parts.length > 1 && protectedSet.has(parts[parts.length - 1])) return true;
  return false;
}

export function isProtectedToolResult(toolNames: readonly string[] | undefined, config: EngineConfig): boolean {
  if (!toolNames || toolNames.length === 0) return false;
  const protectedList = config.context.protectedToolOutputs ?? [];
  return toolNames.some((n) => isProtectedToolName(n, protectedList));
}

/**
 * Deterministic context compiler. It plans what to keep, compress or drop from
 * the outgoing request without touching persisted history. The adapter applies
 * this plan to the harness request.
 *
 * Safety invariants:
 *  - system messages are never dropped; user messages stay verbatim while keepAllUserMessages is on
 *  - messages newer than context.dropOldAssistantAfterMessages are never dropped
 *  - pending (accepted, not yet delivered) messages are always injected
 *  - a message without archive coverage is not dropped
 *  - a protocol group (assistant tool call + results) is dropped or kept together
 */
export function compileContext(input: CompileContextInput): CompiledContextPlan {
  const cfg = input.config;
  const notes: string[] = [...(input.notes ?? [])];
  // Only include memory block when injection is enabled (caller may pass empty block).
  const memoryBlock = cfg.memoryInjection.enabled ? input.memoryBlock : { text: "", tokens: 0, versionHash: "" };

  const systemTokens = input.system.reduce((sum, p) => sum + estimateTokens(p.text), 0);
  const pendingTokens = input.pending.reduce((sum, p) => sum + estimateTokens(p.content) + 16, 0);
  const messageTokensBefore = input.messages.reduce((sum, m) => sum + m.tokens, 0);
  const estimatedBefore = input.messages.reduce((sum, m) => sum + m.tokens, 0) + systemTokens + memoryBlock.tokens;

  const availableForMessages = Math.max(0, input.budgetTokens - systemTokens - memoryBlock.tokens - pendingTokens);
  const n = input.messages.length;
  const recentWindow = Math.max(1, cfg.context.keepRecentMessages);
  const recentStart = Math.max(0, n - recentWindow);

  type State = "keep" | "compress" | "drop";
  const states: State[] = new Array(n).fill("keep");
  const compressSaving: number[] = new Array(n).fill(0);

  const coverageOk = (m: ContextMessageLike): boolean => {
    if (!m.id) return false;
    return input.isArchived ? input.isArchived(m.id) : true;
  };

  // Group indices by protocolGroup; ungrouped messages form singleton groups (oldest first).
  const protocolGroups = (): number[][] => {
    const groups = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const key = input.messages[i].protocolGroup ?? `__single_${i}`;
      const arr = groups.get(key) ?? [];
      arr.push(i);
      groups.set(key, arr);
    }
    return [...groups.entries()].sort((a, b) => a[1][0] - b[1][0]).map(([, indices]) => indices);
  };
  const dropOldAfter = Math.max(1, Math.floor(cfg.context.dropOldAssistantAfterMessages));
  const groupDroppable = (indices: number[]): boolean => {
    for (const i of indices) {
      const m = input.messages[i];
      if (i >= recentStart) return false;
      if (n - i <= dropOldAfter) return false; // messages newer than dropOldAssistantAfterMessages stay verbatim
      if (m.role === "system") return false;
      if (m.role === "user" && cfg.context.keepAllUserMessages) return false;
      if (!["assistant", "tool", "user"].includes(m.role)) return false;
      if (m.journalMessageId) return false;
      if (!coverageOk(m)) return false;
    }
    return true;
  };

  // Monotonic drop watermark: groups dropped on an earlier request stay dropped, so the kept
  // prompt prefix is byte-stable until the request actually exceeds the budget again. Without
  // this, the drop boundary shifted on every request at the budget edge and only the system
  // prompt stayed cached (~37% hit, ~42k uncached input per request observed live).
  const watermarkId = input.stickyDropWatermarkId;
  if (watermarkId) {
    let watermarkIndex = -1;
    for (let i = 0; i < n; i++) {
      const id = input.messages[i].id ?? `idx_${i}`;
      if (id === watermarkId) {
        watermarkIndex = i;
        break;
      }
    }
    if (watermarkIndex >= 0) {
      for (const indices of protocolGroups()) {
        if (indices[indices.length - 1] > watermarkIndex) continue;
        if (!groupDroppable(indices)) continue;
        for (const i of indices) states[i] = "drop";
      }
    }
  }

  // Cache-aware policy: rewriting old messages invalidates the provider's cached prefix from the
  // first changed message onward. In cache-stable mode (default: cacheOptimizer.enabled &&
  // preserveStablePrefix) the request stays append-only while it fits the budget, and old tool
  // outputs are rewritten only when the request would exceed the budget, in quantized batches
  // (compression boundary moves every `cacheStableBatchMessages` messages). With
  // preserveStablePrefix=false (or caching disabled) old tool outputs are compressed eagerly on
  // every request to minimize raw token count even at the cost of cache rebuilds.
  const cacheStable = cfg.cacheOptimizer.enabled && cfg.cacheOptimizer.preserveStablePrefix;
  const batch =
    cacheStable && cfg.context.cacheStableBatchMessages && cfg.context.cacheStableBatchMessages > 0
      ? Math.floor(cfg.context.cacheStableBatchMessages)
      : 1;
  const compressibleEnd = cacheStable && recentStart >= batch ? Math.floor(recentStart / batch) * batch : recentStart;

  // Step 1: find compressible archived tool results (and archived synthetic
  // background/subagent results) outside the recent window, and apply monotonic sticky
  // compressions to both the eligible region and the cache-stable waiting zone.
  const toolRecentStart = Math.max(0, n - Math.max(1, cfg.context.toolOutputRecentWindow));
  const compressionFor = (i: number): { saving: number } | undefined => {
    if (states[i] !== "keep") return undefined;
    const m = input.messages[i];
    if (cfg.context.compressOldToolOutputs && m.isToolResult && m.archiveId && !isProtectedToolResult(m.toolNames, cfg)) {
      if (i >= toolRecentStart) return undefined;
      const note = compressToolNote(m.text ?? "", m.archiveId, m.tokens, cfg);
      const saving = m.tokens - estimateTokens(note);
      return saving > 0 ? { saving } : undefined;
    }
    if (cfg.context.compressOldBackgroundResults && m.isBackgroundResult && m.id && coverageOk(m)) {
      const note = compressBackgroundResultNote(m.text ?? "", m.id, m.tokens, cfg);
      const saving = m.tokens - estimateTokens(note);
      return saving > 0 ? { saving } : undefined;
    }
    return undefined;
  };
  const eligibleCompressions: Array<{ i: number; saving: number }> = [];
  for (let i = 0; i < compressibleEnd; i++) {
    const c = compressionFor(i);
    if (c) eligibleCompressions.push({ i, saving: c.saving });
  }

  // Monotonic: a message compressed on an earlier request stays compressed (including
  // messages still sitting in the cache-stable waiting zone) even when the request is back
  // inside budget, so the prompt prefix is never rewritten back and forth.
  const sticky = new Set(input.stickyCompressedIds ?? []);
  if (sticky.size > 0) {
    for (let i = 0; i < recentStart; i++) {
      if (states[i] !== "keep") continue;
      const id = input.messages[i].id ?? "";
      if (!sticky.has(id)) continue;
      const c = compressionFor(i);
      if (!c) continue;
      states[i] = "compress";
      compressSaving[i] = c.saving;
    }
  }

  // Step 2: calculate tokens after compression for kept messages.
  const currentTokens = (): number => {
    let total = systemTokens + memoryBlock.tokens + pendingTokens;
    for (let i = 0; i < n; i++) {
      if (states[i] === "drop") continue;
      if (states[i] === "compress") total += input.messages[i].tokens - compressSaving[i];
      else total += input.messages[i].tokens;
    }
    return total;
  };

  let total = currentTokens();
  const shouldCompress = eligibleCompressions.length > 0 && (!cacheStable || total > input.budgetTokens);
  if (shouldCompress) {
    for (const e of eligibleCompressions) {
      if (states[e.i] !== "keep") continue;
      states[e.i] = "compress";
      compressSaving[e.i] = e.saving;
      total -= e.saving;
    }
  }
  // (cache-stable mode: while the request fits the budget nothing old is rewritten, keeping the prefix cacheable)

  // The cache-stable batch boundary may leave a few old outputs uncompressed in the
  // waiting zone (between compressibleEnd and recentStart). If the request is still over
  // budget, compress those archived tool/background outputs too, oldest first, leaving the
  // same headroom as the drop path so the prefix stays stable for the next requests. Only
  // when needed.
  if (total > input.budgetTokens && compressibleEnd < recentStart) {
    const ratio =
      cacheStable && Number.isFinite(cfg.context.dropHeadroomRatio)
        ? Math.min(0.5, Math.max(0, cfg.context.dropHeadroomRatio))
        : 0;
    const targetTokens = input.budgetTokens - Math.floor(input.budgetTokens * ratio);
    for (let i = compressibleEnd; i < recentStart && total > targetTokens; i++) {
      const c = compressionFor(i);
      if (!c) continue;
      states[i] = "compress";
      compressSaving[i] = c.saving;
      total -= c.saving;
    }
  }

  // Step 3: if still over budget, drop oldest droppable protocol groups. Drop when doing so can
  // bring the request within budget, or when it recovers at least half of the over-budget excess
  // even if protected content alone keeps the request slightly over the budget (observed bursts:
  // protected floor ~25k vs 24.8k budget kept 300k-700k tokens intact instead of dropping).
  // A marginal drop that leaves most of the excess in place keeps the context intact instead.
  const effectiveTokens = (i: number): number =>
    states[i] === "compress" ? input.messages[i].tokens - compressSaving[i] : input.messages[i].tokens;
  if (total > input.budgetTokens) {
    const droppableGroups: Array<{ indices: number[]; saving: number }> = [];
    for (const indices of protocolGroups()) {
      if (indices.some((i) => states[i] === "drop")) continue; // already dropped by the sticky watermark
      if (!groupDroppable(indices)) continue;
      droppableGroups.push({ indices, saving: indices.reduce((sum, i) => sum + effectiveTokens(i), 0) });
    }
    const maxSaving = droppableGroups.reduce((sum, g) => sum + g.saving, 0);
    const overflow = total - input.budgetTokens;
    const floorFits = total - maxSaving <= input.budgetTokens;
    const recoversMostOverflow = maxSaving > 0 && maxSaving * 2 >= overflow;
    if (droppableGroups.length > 0 && (floorFits || recoversMostOverflow)) {
      // Leave headroom below the budget so the next few requests fit without advancing the drop
      // boundary again; the combined monotonic watermark + headroom keeps the prompt prefix
      // cacheable between drop batches. When protected content alone still exceeds the budget,
      // drop everything droppable down to the protected floor (target = budget).
      const ratio =
        cacheStable && Number.isFinite(cfg.context.dropHeadroomRatio)
          ? Math.min(0.5, Math.max(0, cfg.context.dropHeadroomRatio))
          : 0;
      const targetTokens = floorFits ? input.budgetTokens - Math.floor(input.budgetTokens * ratio) : input.budgetTokens;
      for (const g of droppableGroups) {
        if (total <= targetTokens) break;
        for (const i of g.indices) states[i] = "drop";
        total -= g.saving;
      }
      if (total > input.budgetTokens) {
        notes.push(
          `over budget by ${total - input.budgetTokens} tokens after dropping all ${droppableGroups.length} droppable archived group(s); protected content left intact`,
        );
      }
    } else if (droppableGroups.length > 0) {
      notes.push(
        `over budget by ${overflow} tokens: dropping all ${droppableGroups.length} droppable archived group(s) would recover only ${maxSaving} tokens and still leave the request over budget, so context was kept intact`,
      );
    }
  }

  if (total > input.budgetTokens) {
    notes.push(
      `over budget by ${total - input.budgetTokens} tokens after safe compression/drop; protected content left intact (emergency fallback may be needed)`,
    );
  }

  const keepMessageIds: string[] = [];
  const dropMessageIds: string[] = [];
  const compressMessageIds: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = input.messages[i].id ?? `idx_${i}`;
    if (states[i] === "drop") dropMessageIds.push(id);
    else {
      keepMessageIds.push(id);
      if (states[i] === "compress") compressMessageIds.push(id);
    }
  }

  const compressedTokensSaved = compressSaving.reduce((a, b) => a + b, 0);
  const estimatedAfter = total;

  return {
    budgetTokens: input.budgetTokens,
    budgetReason: input.budgetReason,
    estimatedTokensBefore: estimatedBefore,
    estimatedTokensAfter: estimatedAfter,
    keepMessageIds,
    dropMessageIds,
    compressMessageIds,
    injectedPending: input.pending,
    memoryBlockText: memoryBlock.text,
    memoryBlockTokens: memoryBlock.tokens,
    memoryBlockVersionHash: memoryBlock.versionHash,
    prefixStable: cfg.cacheOptimizer.preserveStablePrefix,
    removedSystemTokens: input.removedSystemTokens,
    removedSystemSources: input.removedSystemSources,
    compressedTokensSaved,
    overBudget: total > input.budgetTokens,
    notes,
  };
}

/** Applies the plan to a tool result text; used by adapters and tests. */
export function compressedToolResultText(
  preview: string,
  archiveId: string,
  originalTokens: number,
  config: EngineConfig,
): string {
  return compressToolNote(preview, archiveId, originalTokens, config);
}

/** Archive-note text for a compressed user-role `<background-result>` message; used by adapters and tests. */
export function compressedBackgroundResultText(
  preview: string,
  messageId: string,
  originalTokens: number,
  config: EngineConfig,
): string {
  return compressBackgroundResultNote(preview, messageId, originalTokens, config);
}
