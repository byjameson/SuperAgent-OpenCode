/**
 * OpenCode v2 adapter for SuperAgent.
 *
 * The plugin object is structurally typed (`ctx: any`) so the core stays
 * harness-independent and this file needs no runtime import of
 * `@opencode/plugin`. Every hook is defensive: a memory-engine failure must
 * never break the user's session, so errors are caught and only surfaced via
 * optional debug logging / adapter_error metrics.
 *
 * Wiring summary:
 *  - session "prompt"      -> durable idempotent journal + memory checkpoint
 *  - session "context"     -> archive raw messages/tool outputs, compile a
 *                             cache-aware context plan, apply system-prompt
 *                             optimization, compress/drop archived tool output,
 *                             inject pending journal messages, append the stable
 *                             memory block to the last user message (not system)
 *  - session "compaction"  -> deterministic structured-memory reconstruction
 *                             summary (skips the native summary LLM call)
 *  - tool transform        -> adds `memory`, `memory_search`, `history`
 *  - tool execute hooks    -> archive tool outputs, track touched files
 *  - events                -> cumulative usage deltas, delivery states,
 *                             cancellation, revert/rollback, fork
 *  - experimental.idle     -> throttled environment verification
 */
import { statSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve } from "node:path";
import { MemoryEngine } from "../../core/engine.js";
import { newRequestRef } from "../../core/journal.js";
import { sha256 } from "../../core/ids.js";
import { MemoryToolService, MEMORY_TOOL_SCHEMAS } from "../../core/tools-service.js";
import { findRepeatedSignature, formatLoopGuardWarning, stableLoopSignature, stableTextSignature } from "../../core/loop-guard.js";
import { isProtectedToolName } from "../../core/context.js";
import { readNearestPackageVersion } from "../../core/version.js";
import { writeStatusSnapshot } from "./status.js";
import { CumulativeUsageTracker, analyzeMessages, applyPlanToMessages, buildMemoryInjectionText, LATE_ATTACH_BOOTSTRAP_HINT, EMPTY_MEMORY_ONBOARDING_HINT, extractFilePathsFromInput, extractResultValue, normalizeCumulativeUsage, partsOf, pendingToOcMessages, toolOutputArchiveId, toolResultToText, } from "./messages.js";
export const ADAPTER_ID = "superagent";
export const ADAPTER_VERSION = readNearestPackageVersion(import.meta.url);
const MEMORY_TOOL_NAMES = new Set(["memory", "memory_search", "history"]);
const BOOTSTRAP_TASK_CATEGORIES = ["Goals", "Subgoals", "TODO", "In Progress", "Next Steps", "Pending Requests", "Blockers", "Dependencies"];
const MAX_TRACKED_FILE_BYTES = 2_000_000;
const MODEL_LIMIT_TTL_MS = 60_000;
/** Brief base shutdown drain so late async aux/title usage events reach the event subscription before close. */
const SHUTDOWN_EVENT_GRACE_MS = 100;
/** Hard cap for the adaptive extension (4x the base grace unless overridden via env). */
const SHUTDOWN_EVENT_MAX_EXTENSIONS = 4;
function configuredShutdownGraceMs() {
    const env = Number(process.env.ADAPTIVE_MEMORY_SHUTDOWN_GRACE_MS);
    if (process.env.ADAPTIVE_MEMORY_SHUTDOWN_GRACE_MS && Number.isFinite(env) && env >= 0)
        return Math.min(5000, Math.floor(env));
    return SHUTDOWN_EVENT_GRACE_MS;
}
function stringifySafe(value) {
    if (typeof value === "string")
        return value;
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
function truncateText(text, max) {
    const limit = Math.max(1_000, max);
    if (text.length <= limit)
        return text;
    return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars by SuperAgent archive limit]`;
}
export function resolveProjectInfo(ctx) {
    const loc = ctx?.location ?? {};
    const proj = loc.project ?? {};
    const dir = String(proj.directory ?? loc.directory ?? process.cwd());
    const rawId = typeof proj.id === "string" ? proj.id : "";
    const normalizedDir = dir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const projectId = rawId && rawId !== "global" ? rawId : `dir_${sha256(normalizedDir).slice(0, 16)}`;
    return { projectId, projectDir: dir };
}
function resolveEngineOptions(ctx) {
    const options = (ctx?.options ?? {});
    const dataDir = typeof options.dataDir === "string" && options.dataDir ? options.dataDir : undefined;
    const configPath = typeof options.configPath === "string" && options.configPath
        ? options.configPath
        : process.env.ADAPTIVE_MEMORY_CONFIG || undefined;
    const candidate = options.config ?? options.overrides;
    const overrides = candidate && typeof candidate === "object" && !Array.isArray(candidate) ? candidate : undefined;
    return { dataDir, configPath, overrides };
}
/**
 * Builds the deterministic compaction reconstruction summary. No LLM call is
 * made: the summary is assembled from structured memory, the durable journal,
 * open verification issues and archive pointers.
 */
export function buildCompactionSummary(engine, projectId, sessionId, cfg) {
    const journal = engine.journal
        .listMessages(sessionId)
        .filter((m) => m.role === "user" && m.content.trim().length > 0 && m.state !== "cancelled");
    const recent = journal.slice(-5);
    const lastRequestText = recent.length ? recent[recent.length - 1].content : "";
    let blockText = "";
    let versionHash = "";
    let records = 0;
    if (cfg.memoryInjection.enabled) {
        const block = engine.retrieval.buildMemoryBlock({
            projectId,
            sessionId,
            maxTokens: cfg.memoryInjection.maxTokens,
            maxRecords: cfg.memoryInjection.maxRecords,
            minImportance: cfg.memoryInjection.minImportance,
            includeCategories: cfg.memoryInjection.includeCategories,
            queryText: lastRequestText,
            autoRetrieveLimit: cfg.memoryInjection.autoRetrieveLimit,
            // Compaction summarises the durable working state into one checkpoint, so include
            // all structured memory (bounded by maxTokens/maxRecords) rather than only the current task chain.
            taskSelection: "all",
            now: Date.now(),
        });
        blockText = block.text;
        versionHash = block.versionHash;
        records = block.recordIds.length;
    }
    const issues = engine.verification.listIssues(projectId, "open").slice(0, 8);
    const lines = [
        "[SuperAgent — deterministic compaction reconstruction]",
        "Conversation history was compacted without a language-model summary call. The structured memory below is the durable working state; original messages and tool outputs remain in the lossless archive.",
        "",
        blockText || "## Adaptive Memory (no records yet)",
    ];
    if (recent.length > 0) {
        lines.push("", "## Recent user requests (from the durable journal)");
        for (const m of recent) {
            lines.push(`- (seq ${m.seq}) ${m.content.replace(/\s+/g, " ").trim().slice(0, 300)}`);
        }
    }
    // Without structured memory records (e.g. a huge first read compacts the session before the
    // model writes any), the summary still needs to say what already happened; otherwise the model
    // may repeat completed tool calls in a loop. Show recent archived tool outputs + messages with
    // retrieval refs so the model can continue instead of re-running work.
    const recentTools = engine.archive.recentToolOutputs(sessionId, 5);
    if (recentTools.length > 0) {
        lines.push("", "## Recent archived tool outputs (already executed; originals in the lossless archive)");
        for (const t of recentTools) {
            const detail = (t.summary || "").replace(/\s+/g, " ").trim().slice(0, 220);
            lines.push(`- ${t.tool}${t.callId ? ` (call ${t.callId})` : ""} ${t.bytes} bytes${t.exitCode !== null ? ` exit=${t.exitCode}` : ""}${detail ? `: ${detail}` : ""} [history retrieve ref "tool:${t.id}"]`);
        }
    }
    const archivedTail = engine.archive
        .recentArchivedMessages(sessionId, 8)
        .filter((m) => !m.text.trimStart().startsWith("<conversation-checkpoint>"))
        .slice(-4);
    if (archivedTail.length > 0) {
        lines.push("", "## Recent archived conversation messages");
        for (const m of archivedTail) {
            const text = m.text.replace(/\s+/g, " ").trim().slice(0, 180);
            if (text)
                lines.push(`- ${m.role}: ${text}`);
        }
    }
    if (issues.length > 0) {
        lines.push("", "## Open memory verification issues");
        for (const issue of issues) {
            lines.push(`- [${issue.kind}]${issue.memoryId ? ` ${issue.memoryId}:` : ""} ${issue.detail.slice(0, 240)}`);
        }
    }
    lines.push("", "## History and memory access", `- The archive holds ${engine.archive.sessionMessageCount(sessionId)} archived messages for this session. Use the \`history\` tool: action:"search" with a query to find earlier messages or tool outputs, and action:"retrieve" with ref "message:<id>" or "tool:<id>" to read the original text.`, "- Use the `memory` tool to persist new durable facts, decisions, constraints and task state; use `memory_search` to look up records not shown above.");
    return { summary: lines.join("\n"), versionHash, records };
}
export const plugin = {
    id: ADAPTER_ID,
    async setup(ctx) {
        const { projectId, projectDir } = resolveProjectInfo(ctx);
        const engine = new MemoryEngine(resolveEngineOptions(ctx));
        const cfg = engine.cfg;
        const toolService = new MemoryToolService(engine);
        const usageTracker = new CumulativeUsageTracker();
        const lastModel = new Map();
        const modelLimitCache = new Map();
        let lastUsageEventAt = 0;
        const debug = (...args) => {
            if (!cfg.debug && !process.env.ADAPTIVE_MEMORY_DEBUG)
                return;
            try {
                console.error("[adaptive-memory]", ...args);
            }
            catch {
                // ignore logging failures
            }
        };
        const logError = (where, err) => {
            const message = err instanceof Error ? err.message : String(err);
            debug(`error in ${where}:`, err instanceof Error ? err.stack ?? message : message);
            try {
                engine.metrics.recordEvent("adapter_error", { projectId, data: { where, message: message.slice(0, 500) } });
            }
            catch {
                // never let metrics recording break the harness
            }
        };
        debug(`setup projectId=${projectId} dir=${projectDir} dataDir=${cfg.dataDir} enabled=${cfg.enabled}`);
        const cleanup = async () => {
            if (cfg.enabled) {
                // OpenCode can emit usage for async title (aux) requests while shutting down.
                // Wait a base grace window so the event subscription can deliver them before the DB
                // closes. If usage events arrive during the window (e.g. main then title), extend the
                // quiet period up to a hard cap so cascading late events are drained too.
                const grace = configuredShutdownGraceMs();
                if (grace > 0) {
                    const deadline = Date.now() + grace * SHUTDOWN_EVENT_MAX_EXTENSIONS;
                    let target = Date.now() + grace;
                    for (;;) {
                        const remaining = target - Date.now();
                        if (remaining <= 0) {
                            const quietAt = lastUsageEventAt + grace;
                            if (lastUsageEventAt > 0 && quietAt > Date.now() && Math.min(quietAt, deadline) > Date.now()) {
                                target = Math.min(quietAt, deadline);
                                continue;
                            }
                            break;
                        }
                        await new Promise((resolve) => setTimeout(resolve, remaining));
                    }
                }
            }
            try {
                abort.abort();
            }
            catch {
                // ignore
            }
            try {
                engine.close();
            }
            catch {
                // ignore
            }
        };
        const abort = new AbortController();
        if (!cfg.enabled) {
            return cleanup;
        }
        const rememberModel = (sessionId, model) => {
            try {
                if (!sessionId || !model || typeof model !== "object")
                    return;
                const m = model;
                const providerID = typeof m.providerID === "string" ? m.providerID : "";
                const modelID = typeof m.id === "string" ? m.id : typeof m.modelID === "string" ? m.modelID : "";
                if (providerID && modelID)
                    lastModel.set(sessionId, { providerID, modelID });
            }
            catch {
                // ignore
            }
        };
        const getModelLimit = async (model) => {
            try {
                if (!model || typeof model !== "object")
                    return undefined;
                const m = model;
                const providerID = typeof m.providerID === "string" ? m.providerID : "";
                const modelID = typeof m.id === "string" ? m.id : typeof m.modelID === "string" ? m.modelID : "";
                if (!providerID || !modelID)
                    return undefined;
                const key = `${providerID}/${modelID}`;
                const cached = modelLimitCache.get(key);
                if (cached && Date.now() - cached.at < MODEL_LIMIT_TTL_MS)
                    return cached.value;
                let entry;
                if (typeof ctx?.model?.list === "function") {
                    let list = ctx.model.list();
                    if (list && typeof list.then === "function")
                        list = await list;
                    if (Array.isArray(list)) {
                        entry = list.find((x) => x &&
                            (x.providerID === providerID || x.provider === providerID) &&
                            (x.id === modelID || x.modelID === modelID));
                    }
                }
                if (!entry && typeof ctx?.model?.get === "function") {
                    let one = ctx.model.get(providerID, modelID);
                    if (one && typeof one.then === "function")
                        one = await one;
                    entry = one;
                }
                const limit = entry?.limit?.context ?? entry?.limit?.input;
                const value = typeof limit === "number" && limit > 0 ? limit : undefined;
                modelLimitCache.set(key, { value, at: Date.now() });
                return value;
            }
            catch {
                return undefined;
            }
        };
        /** Archives raw messages and tool outputs (lossless ground truth) and returns message analysis. */
        const archiveMessages = (sessionId, messages) => {
            const analyzed = analyzeMessages(messages, { sessionId });
            if (!cfg.retention.archiveMessages) {
                // No archive rows are written when archiving is disabled; clear synthetic ids so
                // compression cannot emit notes pointing at missing archive entries.
                for (const a of analyzed)
                    if (a.kind === "tool" && a.archiveId)
                        a.archiveId = undefined;
                return analyzed;
            }
            for (const a of analyzed) {
                try {
                    const msg = a.original;
                    if (a.kind === "tool") {
                        const archiveIds = [];
                        let derivedHistoryResult = false;
                        for (const part of partsOf(msg)) {
                            if (part.type !== "tool-result")
                                continue;
                            const callId = typeof part.id === "string" ? part.id : "";
                            if (!callId)
                                continue;
                            const partTool = typeof part.name === "string" ? part.name.trim() : "";
                            const toolName = partTool || (a.toolNames?.length === 1 ? a.toolNames[0] : "");
                            // `history` retrieve outputs are derived from archive entries that are already stored
                            // losslessly. Re-archiving them duplicates storage and creates archive-of-archive refs
                            // (history outputs retrieved again from history) that the model can chase in a loop.
                            // The archiving of the message stub below still provides drop coverage for the group.
                            if (isProtectedToolName(toolName, ["history"])) {
                                derivedHistoryResult = true;
                                continue;
                            }
                            let rec = engine.archive.findToolOutputByCallId(sessionId, callId);
                            if (!rec) {
                                const extracted = extractResultValue(part.result);
                                const content = truncateText(extracted.text, cfg.retention.maxToolOutputBytes);
                                rec = engine.archive.archiveToolOutput({
                                    id: toolOutputArchiveId(sessionId, callId),
                                    sessionId,
                                    projectId,
                                    tool: toolName || "tool",
                                    callId,
                                    messageId: null,
                                    content,
                                    exitCode: extracted.isError ? 1 : null,
                                });
                            }
                            archiveIds.push(rec.id);
                        }
                        if (derivedHistoryResult) {
                            // No archive row is created for derived history reads; clear the synthetic
                            // archiveId so compression can never emit a note pointing at a missing tool output.
                            a.archiveId = undefined;
                        }
                        else if (archiveIds.length > 1 && a.archiveId) {
                            if (!engine.archive.getToolOutput(a.archiveId)) {
                                engine.archive.archiveToolOutput({
                                    id: a.archiveId,
                                    sessionId,
                                    projectId,
                                    tool: "multiple",
                                    callId: null,
                                    content: truncateText(a.text, cfg.retention.maxToolOutputBytes),
                                });
                            }
                        }
                        if (!engine.archive.hasArchivedMessage(a.id)) {
                            engine.archive.archiveMessage({
                                messageId: a.id,
                                sessionId,
                                projectId,
                                role: "tool",
                                text: `[tool outputs archived: ${archiveIds.map((id) => `tool:${id}`).join(", ") || "none"}]`,
                            });
                        }
                    }
                    else if (!engine.archive.hasArchivedMessage(a.id)) {
                        engine.archive.archiveMessage({
                            messageId: a.id,
                            sessionId,
                            projectId,
                            role: a.role,
                            content: msg.content,
                            text: a.text,
                        });
                    }
                }
                catch (err) {
                    if (a.kind === "tool")
                        a.archiveId = undefined;
                    logError("archive", err);
                }
            }
            return analyzed;
        };
        const safeHook = async (domain, name, callback) => {
            try {
                if (!domain || typeof domain.hook !== "function")
                    return;
                await domain.hook(name, callback);
            }
            catch (err) {
                logError(`hook:${name}`, err);
            }
        };
        // ------------------------------------------------------------ proactive compaction (disable footgun guard)
        // OpenCode estimates auto-compaction from the request after our context hook has
        // compressed it, so raw stored history can grow far past the provider window while
        // the plugin is active. If the plugin is later disabled, native requests/compaction
        // can then fail with provider 400s. While active, track raw archived growth since
        // the last compaction and ask the host to compact before it becomes dangerous.
        const proactiveLastAttempt = new Map();
        const lastCompileBySession = new Map();
        const proactiveMarkKey = (sessionId) => `proactive_compaction_mark:${sessionId}`;
        const archiveUsageForSession = (sessionId) => {
            try {
                const m = engine.db.get("SELECT COUNT(*) c, COALESCE(SUM(LENGTH(text)), 0) chars FROM archived_messages WHERE session_id = ?", sessionId);
                const t = engine.db.get("SELECT COUNT(*) c, COALESCE(SUM(LENGTH(content)), 0) chars FROM tool_outputs WHERE session_id = ?", sessionId);
                return { count: Number(m?.c ?? 0) + Number(t?.c ?? 0), chars: Number(m?.chars ?? 0) + Number(t?.chars ?? 0) };
            }
            catch {
                return { count: 0, chars: 0 };
            }
        };
        const readProactiveMark = (sessionId) => {
            try {
                const row = engine.db.get("SELECT value FROM meta WHERE key = ?", proactiveMarkKey(sessionId));
                if (!row?.value)
                    return { count: 0, chars: 0 };
                const parsed = JSON.parse(row.value);
                return { count: Number(parsed.count ?? 0), chars: Number(parsed.chars ?? 0) };
            }
            catch {
                return { count: 0, chars: 0 };
            }
        };
        const markCompactionDone = (sessionId) => {
            try {
                const usage = archiveUsageForSession(sessionId);
                engine.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)", proactiveMarkKey(sessionId), JSON.stringify({ count: usage.count, chars: usage.chars, at: Date.now() }));
            }
            catch (err) {
                logError("proactive-compaction-mark", err);
            }
        };
        const maybeRequestProactiveCompaction = async (sessionId, trigger) => {
            try {
                if (!cfg.compaction.proactive || !sessionId)
                    return;
                const compactFn = ctx?.session?.compact;
                if (typeof compactFn !== "function")
                    return;
                const now = Date.now();
                const last = proactiveLastAttempt.get(sessionId) ?? 0;
                if (now - last < cfg.compaction.proactiveCooldownMs)
                    return;
                const usage = archiveUsageForSession(sessionId);
                const mark = readProactiveMark(sessionId);
                const deltaCount = Math.max(0, usage.count - mark.count);
                const deltaChars = Math.max(0, usage.chars - mark.chars);
                if (deltaCount < cfg.compaction.proactiveMinArchivedMessages && deltaChars < cfg.compaction.proactiveMaxChars)
                    return;
                proactiveLastAttempt.set(sessionId, now);
                await compactFn.call(ctx.session, { sessionID: sessionId });
                engine.metrics.recordEvent("proactive_compaction_requested", {
                    sessionId,
                    projectId,
                    data: { trigger, deltaCount, deltaChars, totalCount: usage.count, totalChars: usage.chars },
                });
            }
            catch (err) {
                logError("proactive-compaction", err);
                try {
                    engine.metrics.recordEvent("proactive_compaction_failed", {
                        sessionId: sessionId || null,
                        projectId,
                        data: { trigger, message: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300) },
                    });
                }
                catch {
                    // ignore metrics failure
                }
            }
        };
        // ------------------------------------------------------------ child/subagent sessions
        // OpenCode runs every `task` subagent in its own session linked via `parentID`. Rewriting
        // and memory-injecting those short-lived sessions is pure overhead, and in long fan-out
        // runs it multiplies requests and uncached input tokens. They are skipped by default
        // (`context.skipChildSessions`); forked sessions (parentID but created via the fork hook)
        // are kept so a user who forks a conversation keeps its memory.
        const childSessionIds = new Set();
        const forkedSessionIds = new Set();
        const childCheckCache = new Map();
        const skippedChildren = new Set();
        const readSessionInfo = async (sessionId) => {
            try {
                const client = ctx?.client;
                if (client && typeof client.session?.get === "function") {
                    let res = client.session.get({ path: { id: sessionId } });
                    if (res && typeof res.then === "function")
                        res = await res;
                    const info = (res?.data ?? res);
                    const parent = typeof info?.parentID === "string" ? info.parentID : typeof info?.parentId === "string" ? info.parentId : "";
                    const fork = info?.fork ?? info?.forked;
                    const forked = !!(fork && (typeof fork !== "object" || fork.sessionID || fork.sessionId || fork.parentID || fork.sourceSessionID || Object.keys(fork).length > 0));
                    return { parent: parent && parent !== sessionId ? parent : "", forked };
                }
            }
            catch {
                // best effort; a missing client or lookup failure just leaves the session unflagged
            }
            return { parent: "", forked: false };
        };
        const isChildSession = async (sessionId) => {
            if (!sessionId || !cfg.context.skipChildSessions)
                return false;
            if (forkedSessionIds.has(sessionId))
                return false;
            if (childSessionIds.has(sessionId))
                return true;
            const cached = childCheckCache.get(sessionId);
            if (cached !== undefined)
                return cached;
            const info = await readSessionInfo(sessionId);
            if (info.forked) {
                // Forked sessions carry parentID too, but are user continuations, not subagent children.
                forkedSessionIds.add(sessionId);
                childSessionIds.delete(sessionId);
                childCheckCache.set(sessionId, false);
                return false;
            }
            const child = !!info.parent;
            childCheckCache.set(sessionId, child);
            if (child)
                childSessionIds.add(sessionId);
            return child;
        };
        const reportChildSkip = (sessionId) => {
            if (skippedChildren.has(sessionId))
                return;
            skippedChildren.add(sessionId);
            try {
                engine.metrics.recordEvent("child_session_skipped", { sessionId, projectId, data: { reason: "subagent child session" } });
            }
            catch {
                // metrics are best effort
            }
        };
        // ------------------------------------------------------------ session: prompt
        await safeHook(ctx.session, "prompt", async (ev) => {
            try {
                if (!ev || typeof ev !== "object")
                    return;
                const sessionId = String(ev.sessionID ?? "");
                const messageId = String(ev.messageID ?? "");
                if (!sessionId || !messageId)
                    return;
                if (await isChildSession(sessionId)) {
                    reportChildSkip(sessionId);
                    return;
                }
                const prompt = (ev.prompt ?? {});
                const text = typeof prompt.text === "string" ? prompt.text : "";
                const files = Array.isArray(prompt.files) ? prompt.files : [];
                const delivery = ev.delivery === "queue" ? "queue" : "steer";
                const res = engine.journalMessage({
                    messageId,
                    sessionId,
                    projectId,
                    role: "user",
                    content: text,
                    attachments: files,
                    metadata: { delivery, agent: typeof ev.agent === "string" ? ev.agent : undefined, metadata: ev.metadata },
                    delivery,
                });
                if (!res.duplicate) {
                    engine.checkpoints.create({
                        sessionId,
                        projectId,
                        messageId,
                        seq: res.message.seq,
                        label: `before prompt: ${text.replace(/\s+/g, " ").slice(0, 80)}`,
                    });
                    engine.metrics.recordEvent("prompt_journaled", { sessionId, projectId, data: { seq: res.message.seq, chars: text.length, delivery } });
                }
                else {
                    engine.metrics.recordEvent("duplicate_message", { sessionId, projectId, data: { messageId } });
                }
                // Later prompts in a process that already stored memory/archive get the extra tools.
                maybeEnsureExtraTools();
            }
            catch (err) {
                logError("prompt", err);
            }
        });
        // ------------------------------------------------------------ session: context
        await safeHook(ctx.session, "context", async (ev) => {
            try {
                if (!ev || typeof ev !== "object")
                    return;
                const sessionId = String(ev.sessionID ?? "");
                if (!sessionId)
                    return;
                if (await isChildSession(sessionId)) {
                    reportChildSkip(sessionId);
                    return;
                }
                rememberModel(sessionId, ev.model);
                const originalMessages = Array.isArray(ev.messages) ? ev.messages : [];
                const analyzed = archiveMessages(sessionId, originalMessages);
                // Backfill the durable journal for user messages that were not seen by the prompt hook
                // (pre-existing history, forked sessions, or a hook that ran before journaling was enabled).
                // Harness-generated compaction checkpoints are user-role protocol messages, not user prompts:
                // they stay in the archive but must not consume journal sequence numbers or look like prompts.
                const backfilledUserIds = [];
                for (const a of analyzed) {
                    if (a.kind !== "user" || !a.id)
                        continue;
                    // Synthetic host-injected entries are not real user prompts.
                    if (/^<(conversation-checkpoint|background-result)\b/i.test(a.text.trimStart()))
                        continue;
                    try {
                        if (!engine.journal.getMessage(a.id)) {
                            const backfilled = engine.journalMessage({
                                messageId: a.id,
                                sessionId,
                                projectId,
                                role: "user",
                                content: a.text,
                                attachments: [],
                                metadata: { backfilled: true },
                            });
                            if (!backfilled.duplicate)
                                backfilledUserIds.push(a.id);
                        }
                    }
                    catch (err) {
                        logError("journal-backfill", err);
                    }
                }
                // Late attach: this session already had earlier user prompts before memory tracking saw it.
                // Only trigger when a backfilled user message is older than the latest user message, so a
                // fresh session's first request (or a synthetic single-user context) stays quiet. The hint is
                // injected once per session and only when no active task-like memory exists yet; the core
                // still does not extract goals from text itself — the main model persists them via `memory`.
                const analyzedUserIds = analyzed.filter((a) => a.kind === "user" && a.id).map((a) => a.id);
                const latestUserId = analyzedUserIds.length ? analyzedUserIds[analyzedUserIds.length - 1] : "";
                const priorBackfilled = backfilledUserIds.filter((id) => id !== latestUserId);
                const lateAttachBootstrapKey = `late_attach_bootstrap:${projectId}:${sessionId}`;
                let bootstrapHint = false;
                if (priorBackfilled.length > 0 && cfg.memoryInjection.enabled && cfg.memoryInjection.lateAttachBootstrap) {
                    try {
                        const alreadyBootstrapped = !!engine.db.get("SELECT 1 AS present FROM meta WHERE key = ?", lateAttachBootstrapKey);
                        if (!alreadyBootstrapped) {
                            const activeTaskCount = engine.memory.countActive({
                                projectId,
                                sessionId,
                                branchId: sessionId,
                                statuses: ["active"],
                                categories: BOOTSTRAP_TASK_CATEGORIES,
                            });
                            bootstrapHint = activeTaskCount === 0;
                        }
                    }
                    catch (err) {
                        logError("late-attach-bootstrap", err);
                    }
                }
                const presentUserIds = analyzed.filter((a) => a.kind === "user").map((a) => a.id);
                let pending = [];
                if (cfg.queue.injectPending) {
                    try {
                        pending = engine.pendingForInjection(sessionId, presentUserIds).pending;
                    }
                    catch (err) {
                        logError("pending", err);
                    }
                }
                const pendingIds = new Set(pending.map((p) => p.messageId));
                const lastUserText = [...analyzed].reverse().find((a) => a.kind === "user" && !pendingIds.has(a.id))?.text ?? "";
                const fileSet = new Set();
                for (const a of analyzed.slice(-24)) {
                    if (a.kind !== "assistant")
                        continue;
                    for (const p of partsOf(a.original)) {
                        if (p.type !== "tool-call")
                            continue;
                        for (const raw of extractFilePathsFromInput(p.input)) {
                            try {
                                fileSet.add(isAbsolute(raw) ? normalize(raw) : resolve(projectDir, raw));
                            }
                            catch {
                                // ignore malformed paths
                            }
                        }
                    }
                }
                let errorText;
                for (let i = analyzed.length - 1; i >= 0; i--) {
                    const a = analyzed[i];
                    if (a.kind === "tool" && a.errorText) {
                        errorText = a.errorText;
                        break;
                    }
                    if (a.kind === "assistant")
                        break;
                }
                const modelLimit = await getModelLimit(ev.model);
                const outcome = engine.compileContext({
                    sessionId,
                    projectId,
                    system: Array.isArray(ev.system) ? ev.system : [],
                    messages: analyzed,
                    pending,
                    modelLimitTokens: modelLimit,
                    taskText: lastUserText,
                    files: [...fileSet].slice(-8),
                    errorText,
                });
                // Apply optimized system prompt (covers removed parts, minimal mode and stripped lines).
                if (Array.isArray(ev.system)) {
                    ev.system.splice(0, ev.system.length, ...outcome.optimizedSystem);
                }
                if (outcome.findings.length > 0) {
                    engine.metrics.recordEvent("prompt_optimizer_findings", {
                        sessionId,
                        projectId,
                        data: {
                            count: outcome.findings.length,
                            kinds: [...new Set(outcome.findings.map((f) => f.kind))],
                            removed: outcome.promptOptimization.removedTokens,
                            mode: cfg.promptOptimizer.mode,
                        },
                    });
                }
                // Apply context plan: drop whole archived protocol groups, compress old archived tool results.
                const rewritten = applyPlanToMessages(originalMessages, analyzed, outcome.plan, cfg);
                if (outcome.plan.injectedPending.length > 0) {
                    rewritten.push(...pendingToOcMessages(outcome.plan.injectedPending));
                }
                // Cache-aware injection: the memory block is sent as a trailing user-role message at the very end
                // of the request. It is never placed in the system prompt, and it does not modify the real user
                // message, so system + all earlier history stay byte-identical between requests and keep the
                // provider's prefix cache warm. Only the trailing block itself changes (and only when memory changes).
                // One-time task-continuity reminder for sessions that started with the plugin but have
                // no structured memory yet. Suppressed on the very first provider request (only the
                // current user prompt exists) and after the first previous turn it fires once per session.
                const emptyMemoryOnboardingKey = `empty_memory_onboarding:${projectId}:${sessionId}`;
                let emptyMemoryOnboarding = false;
                if (cfg.memoryInjection.enabled &&
                    cfg.memoryInjection.emptyMemoryOnboarding &&
                    !bootstrapHint &&
                    !outcome.plan.memoryBlockText &&
                    analyzed.length >= 2) {
                    try {
                        const alreadyOnboarded = !!engine.db.get("SELECT 1 AS present FROM meta WHERE key = ?", emptyMemoryOnboardingKey);
                        emptyMemoryOnboarding = !alreadyOnboarded;
                    }
                    catch (err) {
                        logError("empty-memory-onboarding", err);
                    }
                }
                if (cfg.memoryInjection.enabled && (outcome.plan.memoryBlockText || bootstrapHint || emptyMemoryOnboarding)) {
                    const blockText = outcome.plan.memoryBlockText || "## Adaptive Memory (no records yet)";
                    const extraInstruction = bootstrapHint ? LATE_ATTACH_BOOTSTRAP_HINT : emptyMemoryOnboarding ? EMPTY_MEMORY_ONBOARDING_HINT : undefined;
                    const injection = buildMemoryInjectionText(blockText, extraInstruction);
                    rewritten.push({ id: "am_memory_context", role: "user", content: [{ type: "text", text: injection }] });
                    if (bootstrapHint) {
                        try {
                            engine.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)", lateAttachBootstrapKey, String(Date.now()));
                            engine.metrics.recordEvent("late_attach_bootstrap", {
                                sessionId,
                                projectId,
                                data: {
                                    backfilledUsers: priorBackfilled.length,
                                    historyMessages: analyzed.length,
                                    hintChars: LATE_ATTACH_BOOTSTRAP_HINT.length,
                                },
                            });
                        }
                        catch (err) {
                            logError("late-attach-bootstrap-marker", err);
                        }
                        // The archive now has earlier history; make sure the next request can retrieve it.
                        maybeEnsureExtraTools();
                    }
                    if (emptyMemoryOnboarding) {
                        try {
                            engine.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)", emptyMemoryOnboardingKey, String(Date.now()));
                            engine.metrics.recordEvent("memory_onboarding_hint", {
                                sessionId,
                                projectId,
                                data: { historyMessages: analyzed.length, hintChars: EMPTY_MEMORY_ONBOARDING_HINT.length },
                            });
                        }
                        catch (err) {
                            logError("empty-memory-onboarding-marker", err);
                        }
                        // Do not eagerly register retrieval tools here: keep the cold-start lazy tool
                        // exposure contract; a memory write or over-budget compile exposes them.
                    }
                }
                // Non-destructive loop guard: if the model keeps repeating the same tool call or the
                // same assistant message, append a clear warning to the next outgoing request so it can
                // break out instead of burning a long session on the same step.
                if (cfg.loopGuard.enabled) {
                    const toolSignatures = [];
                    const toolLabels = new Map();
                    const assistantSamples = new Map();
                    let lastAssistantSig = "";
                    let consecutiveAssistant = 0;
                    let repeatedAssistant = { signature: "", count: 0 };
                    for (const a of analyzed) {
                        if (a.kind === "user") {
                            lastAssistantSig = "";
                            consecutiveAssistant = 0;
                            continue;
                        }
                        if (a.kind !== "assistant")
                            continue;
                        for (const p of partsOf(a.original)) {
                            if (p.type !== "tool-call")
                                continue;
                            const label = typeof p.name === "string" && p.name.trim() ? p.name.trim() : "tool";
                            const sig = stableLoopSignature(label, p.input);
                            toolSignatures.push(sig);
                            if (!toolLabels.has(sig))
                                toolLabels.set(sig, label);
                        }
                        const text = String(a.text || "").trim();
                        if (!text)
                            continue;
                        const sig = stableTextSignature(text);
                        if (!assistantSamples.has(sig))
                            assistantSamples.set(sig, text.replace(/\s+/g, " ").slice(0, 80));
                        if (sig === lastAssistantSig)
                            consecutiveAssistant++;
                        else {
                            lastAssistantSig = sig;
                            consecutiveAssistant = 1;
                        }
                        if (consecutiveAssistant >= cfg.loopGuard.repeatedAssistantMessages && consecutiveAssistant > repeatedAssistant.count) {
                            repeatedAssistant = { signature: sig, count: consecutiveAssistant };
                        }
                    }
                    const loopGuardWarnings = [];
                    const repeatedTool = findRepeatedSignature(toolSignatures, cfg.loopGuard.repeatedToolCalls, cfg.loopGuard.windowSize);
                    if (repeatedTool) {
                        const label = toolLabels.get(repeatedTool.signature) ?? "tool";
                        loopGuardWarnings.push(formatLoopGuardWarning({ kind: "tool", count: repeatedTool.count, label }));
                        engine.metrics.recordEvent("loop_guard_warning", { sessionId, projectId, data: { kind: "tool", count: repeatedTool.count, tool: label } });
                    }
                    if (repeatedAssistant.count >= cfg.loopGuard.repeatedAssistantMessages) {
                        const sample = assistantSamples.get(repeatedAssistant.signature) ?? "assistant message";
                        loopGuardWarnings.push(formatLoopGuardWarning({ kind: "assistant", count: repeatedAssistant.count, label: sample }));
                        engine.metrics.recordEvent("loop_guard_warning", { sessionId, projectId, data: { kind: "assistant", count: repeatedAssistant.count } });
                    }
                    if (loopGuardWarnings.length > 0) {
                        rewritten.push({ id: "am_loop_guard", role: "user", content: [{ type: "text", text: loopGuardWarnings.join("\n\n") }] });
                    }
                }
                // A cold-start first turn can emit archive notes (compressed old tool results) or drop
                // archived protocol groups before any memory write or follow-up prompt. Tool-registry
                // changes made inside this hook take effect on the NEXT provider request, so trigger on
                // any over-budget/compressed/dropped plan: the request after an over-budget tool result
                // already has the retrieval tools by the time the archive note appears.
                if (outcome.plan.compressMessageIds.length > 0 || outcome.plan.dropMessageIds.length > 0 || outcome.plan.overBudget || analyzed.some((a) => a.kind === "user" && a.text.trimStart().startsWith("<conversation-checkpoint>"))) {
                    maybeEnsureExtraTools();
                }
                if (Array.isArray(ev.messages)) {
                    ev.messages.splice(0, ev.messages.length, ...rewritten);
                }
                // Mark every journaled user message that is part of this outgoing request as in-flight.
                const inFlightIds = [];
                for (const a of analyzed) {
                    if (a.kind !== "user")
                        continue;
                    try {
                        const jm = engine.journal.getMessage(a.id);
                        if (jm && (jm.state === "received" || jm.state === "queued" || jm.state === "failed" || jm.state === "delivery_unknown")) {
                            inFlightIds.push(a.id);
                        }
                    }
                    catch (err) {
                        logError("markInFlight", err);
                    }
                }
                for (const p of outcome.plan.injectedPending)
                    inFlightIds.push(p.messageId);
                if (inFlightIds.length > 0)
                    engine.markInFlight(inFlightIds, newRequestRef());
                const compileSnapshot = {
                    budgetTokens: outcome.plan.budgetTokens,
                    budgetReason: outcome.plan.budgetReason,
                    estimatedTokensBefore: outcome.plan.estimatedTokensBefore,
                    estimatedTokensAfter: outcome.plan.estimatedTokensAfter,
                    compressedMessages: outcome.plan.compressMessageIds.length,
                    droppedMessages: outcome.plan.dropMessageIds.length,
                    memoryBlockTokens: outcome.plan.memoryBlockTokens,
                    memoryBlockChars: outcome.plan.memoryBlockText.length,
                    overBudget: outcome.plan.overBudget,
                };
                lastCompileBySession.set(sessionId, compileSnapshot);
                await maybeRequestProactiveCompaction(sessionId, "context");
                const modelInfo = lastModel.get(sessionId);
                writeStatusSnapshot(engine, cfg, {
                    projectId,
                    projectDir,
                    sessionId,
                    lastCompile: compileSnapshot,
                    provider: modelInfo?.providerID ?? null,
                    model: modelInfo?.modelID ?? null,
                });
            }
            catch (err) {
                logError("context", err);
            }
        });
        // ------------------------------------------------------------ session: compaction
        await safeHook(ctx.session, "compaction", async (ev) => {
            try {
                if (!ev || typeof ev !== "object")
                    return;
                const sessionId = String(ev.sessionID ?? "");
                if (!sessionId)
                    return;
                if (await isChildSession(sessionId)) {
                    reportChildSkip(sessionId);
                    return;
                }
                rememberModel(sessionId, ev.model);
                const messages = Array.isArray(ev.messages) ? ev.messages : [];
                archiveMessages(sessionId, messages);
                markCompactionDone(sessionId);
                if (!cfg.compaction.replaceNative) {
                    engine.metrics.recordEvent("compaction_native_allowed", { sessionId, projectId, data: { reason: "compaction.replaceNative=false" } });
                    return;
                }
                const built = buildCompactionSummary(engine, projectId, sessionId, cfg);
                ev.result = {
                    summary: built.summary,
                    metadata: {
                        source: ADAPTER_ID,
                        version: ADAPTER_VERSION,
                        memoryRecords: built.records,
                        memoryBlockVersion: built.versionHash,
                    },
                };
                // The deterministic summary points at the archive; make sure retrieval tools are
                // registered for the post-compaction request even before any memory write/prompt hook.
                maybeEnsureExtraTools();
                engine.metrics.recordEvent("compaction_replaced", {
                    sessionId,
                    projectId,
                    data: { summaryChars: built.summary.length, memoryRecords: built.records, memoryBlockVersion: built.versionHash },
                });
            }
            catch (err) {
                logError("compaction", err);
                try {
                    engine.metrics.recordEvent("compaction_native_fallback", { projectId, data: { reason: "reconstruction failed" } });
                    if (cfg.compaction.fallbackEnabled === false && ev && typeof ev === "object") {
                        // Never let an LLM summary run when the user configured "no native fallback".
                        ev.result = {
                            summary: "[SuperAgent] Deterministic compaction reconstruction failed and native fallback is disabled. Durable memory could not be rendered; use the `memory_search` and `history` tools to recover state from the archive.",
                            metadata: { source: ADAPTER_ID, fallback: "minimal" },
                        };
                    }
                }
                catch {
                    // ignore
                }
            }
        });
        // ------------------------------------------------------------ session: retry / fork (informational)
        await safeHook(ctx.session, "retry", (ev) => {
            try {
                const err = ev?.error ?? {};
                engine.metrics.recordEvent("session_retry", {
                    sessionId: typeof ev?.sessionID === "string" ? ev.sessionID : null,
                    projectId,
                    data: { attempt: ev?.attempt, errorType: err.type, message: String(err.message ?? "").slice(0, 200) },
                });
            }
            catch (err) {
                logError("retry", err);
            }
        });
        await safeHook(ctx.session, "fork", (ev) => {
            try {
                const forkSessionId = typeof ev?.sessionID === "string"
                    ? ev.sessionID
                    : typeof ev?.session?.id === "string"
                        ? ev.session.id
                        : typeof ev?.id === "string"
                            ? ev.id
                            : "";
                if (forkSessionId) {
                    forkedSessionIds.add(forkSessionId);
                    childSessionIds.delete(forkSessionId);
                    childCheckCache.set(forkSessionId, false);
                }
                engine.metrics.recordEvent("adapter_fork_hook", {
                    sessionId: forkSessionId || null,
                    projectId,
                });
            }
            catch (err) {
                logError("fork", err);
            }
        });
        // ------------------------------------------------------------ session: idle -> throttled verification + proactive compaction
        let lastVerifyAt = 0;
        await safeHook(ctx.session, "experimental.idle", async (ev) => {
            try {
                const idleSessionId = typeof ev?.sessionID === "string" ? ev.sessionID : "";
                if (cfg.environment.verifyOnIdle) {
                    const now = Date.now();
                    if (now - lastVerifyAt >= cfg.environment.idleVerifyMinIntervalMs) {
                        lastVerifyAt = now;
                        const res = engine.verify(projectId);
                        engine.metrics.recordEvent("idle_verify", {
                            sessionId: idleSessionId || null,
                            projectId,
                            data: { newIssues: res.newIssues, staleFiles: res.staleFiles.length, openIssues: res.openIssues.length },
                        });
                    }
                }
                if (idleSessionId) {
                    await maybeRequestProactiveCompaction(idleSessionId, "idle");
                    const modelInfo = lastModel.get(idleSessionId);
                    writeStatusSnapshot(engine, cfg, {
                        projectId,
                        projectDir,
                        sessionId: idleSessionId,
                        lastCompile: lastCompileBySession.get(idleSessionId),
                        provider: modelInfo?.providerID ?? null,
                        model: modelInfo?.modelID ?? null,
                    });
                }
            }
            catch (err) {
                logError("idle", err);
            }
        });
        // ------------------------------------------------------------ tools
        const allToolKeys = ["memory", "memory_search", "history"];
        let registeredTools = null;
        const registeredToolKeys = new Set();
        const hasStoredContext = () => {
            try {
                if (engine.db.get("SELECT 1 AS present FROM memories WHERE project_id = ? LIMIT 1", projectId))
                    return true;
                if (engine.db.get("SELECT 1 AS present FROM archived_messages WHERE project_id = ? LIMIT 1", projectId))
                    return true;
                if (engine.db.get("SELECT 1 AS present FROM tool_outputs WHERE project_id = ? LIMIT 1", projectId))
                    return true;
                return false;
            }
            catch {
                // Fail open: if the state check fails, expose the full tool set.
                return true;
            }
        };
        const registerTool = (tools, key) => {
            const def = MEMORY_TOOL_SCHEMAS[key];
            const execute = (input, tctx) => executeMemoryTool(def.name, input, tctx);
            let existing;
            try {
                const existingTools = typeof tools.list === "function" ? tools.list() : [];
                if (Array.isArray(existingTools))
                    existing = existingTools.find((t) => t && t.name === def.name);
            }
            catch {
                existing = undefined;
            }
            // `codemode: false` registers these as normal directly-callable tools (their JSON schemas
            // are sent to the model) instead of Code-Mode-only tools hidden behind `execute` + search().
            const options = { codemode: false };
            if (existing && typeof tools.update === "function") {
                tools.update(existing.id, (t) => {
                    t.description = def.description;
                    t.input = def.inputSchema;
                    t.execute = execute;
                    t.options = { ...(t.options ?? {}), ...options };
                });
            }
            else {
                tools.add({
                    name: def.name,
                    description: def.description,
                    input: def.inputSchema,
                    execute,
                    options,
                });
            }
            registeredToolKeys.add(key);
        };
        const ensureAllTools = () => {
            if (!registeredTools)
                return;
            for (const key of allToolKeys) {
                if (registeredToolKeys.has(key))
                    continue;
                try {
                    registerTool(registeredTools, key);
                }
                catch (err) {
                    logError("tool.ensure", err);
                }
            }
        };
        // Cache-stable sessions must expose the exact same tool list, in the exact same order,
        // from the very first request. Adding tools later changes the request prefix and
        // invalidates the provider prompt cache for the whole conversation.
        const cacheStableToolPrefix = () => cfg.cacheOptimizer.enabled && cfg.cacheOptimizer.preserveStablePrefix;
        // Cold-start laziness is only safe when prefix stability is disabled: a fresh project/
        // session gets `memory` first, and `memory_search`/`history` are added once stored
        // memory/archive exists.
        const maybeEnsureExtraTools = () => {
            try {
                if (cacheStableToolPrefix() || hasStoredContext())
                    ensureAllTools();
            }
            catch {
                // never let tool exposure fail a hook
            }
        };
        const executeMemoryTool = async (name, input, tctx) => {
            const callCtx = {
                projectId,
                sessionId: typeof tctx?.sessionID === "string" ? tctx.sessionID : null,
                agent: typeof tctx?.agent === "string" ? tctx.agent : undefined,
                projectDir,
            };
            let result;
            if (name === "memory")
                result = toolService.memory(input, callCtx);
            else if (name === "memory_search")
                result = toolService.memorySearch(input, callCtx);
            else
                result = toolService.history(input, callCtx);
            if (result.isError)
                throw new Error(result.content);
            if (name === "memory")
                maybeEnsureExtraTools();
            return { content: [{ type: "text", text: result.content }] };
        };
        try {
            if (typeof ctx?.tool?.transform === "function") {
                await ctx.tool.transform((tools) => {
                    registeredTools = tools;
                    registeredToolKeys.clear();
                    const initialKeys = cacheStableToolPrefix() || hasStoredContext() ? allToolKeys : ["memory"];
                    for (const key of initialKeys)
                        registerTool(tools, key);
                });
            }
        }
        catch (err) {
            logError("tool.transform", err);
        }
        const trackFilesFromInput = (input) => {
            if (!cfg.environment.trackToolFiles)
                return;
            for (const raw of extractFilePathsFromInput(input)) {
                try {
                    const abs = isAbsolute(raw) ? normalize(raw) : resolve(projectDir, raw);
                    const rel = relative(projectDir, abs);
                    if (!rel || rel.startsWith("..") || isAbsolute(rel))
                        continue;
                    const st = statSync(abs);
                    if (!st.isFile() || st.size > MAX_TRACKED_FILE_BYTES)
                        continue;
                    engine.trackFile(projectId, abs);
                }
                catch {
                    // file may not exist, be a directory, or be unreadable: tracking is best-effort
                }
            }
        };
        // execute.before MUST NOT throw: a rejection fails the user's tool call.
        await safeHook(ctx.tool, "execute.before", (ev) => {
            try {
                if (!ev || typeof ev !== "object")
                    return;
                if (MEMORY_TOOL_NAMES.has(String(ev.tool ?? "")))
                    return;
                trackFilesFromInput(ev.input);
            }
            catch (err) {
                logError("tool.before", err);
            }
        });
        await safeHook(ctx.tool, "execute.after", async (ev) => {
            try {
                if (!ev || typeof ev !== "object")
                    return;
                const tool = String(ev.tool ?? "tool");
                if (MEMORY_TOOL_NAMES.has(tool))
                    return;
                const sessionId = String(ev.sessionID ?? "");
                if (await isChildSession(sessionId))
                    return;
                if (cfg.retention.archiveMessages && sessionId) {
                    const callId = String(ev.id ?? "");
                    if (callId && !engine.archive.findToolOutputByCallId(sessionId, callId)) {
                        let content = "";
                        if (ev.status === "completed")
                            content = toolResultToText(ev.result);
                        else if (ev.status === "error") {
                            const err = ev.error;
                            content =
                                (err && typeof err.message === "string" && err.message) ||
                                    (err && typeof err.error?.message === "string" ? err.error.message : "") ||
                                    stringifySafe(err ?? "tool error");
                        }
                        if (content) {
                            engine.archive.archiveToolOutput({
                                id: toolOutputArchiveId(sessionId, callId),
                                sessionId,
                                projectId,
                                tool,
                                callId,
                                messageId: typeof ev.messageID === "string" ? ev.messageID : null,
                                content: truncateText(content, cfg.retention.maxToolOutputBytes),
                                exitCode: ev.status === "error" ? 1 : null,
                            });
                        }
                    }
                }
                trackFilesFromInput(ev.input);
            }
            catch (err) {
                logError("tool.after", err);
            }
        });
        // ------------------------------------------------------------ events
        const markProviderAccepted = (sessionId) => {
            try {
                const ids = engine.journal
                    .listMessages(sessionId)
                    .filter((m) => m.state === "in_flight")
                    .map((m) => m.messageId);
                if (ids.length > 0)
                    engine.markProviderAccepted(ids);
            }
            catch (err) {
                logError("markProviderAccepted", err);
            }
        };
        const rollbackForRevert = (sessionId, toMessageId) => {
            const checkpoints = engine.checkpoints.list(sessionId);
            if (checkpoints.length === 0) {
                engine.metrics.recordEvent("revert_no_checkpoint", { sessionId, projectId, data: { to: toMessageId } });
                return;
            }
            let cp = [...checkpoints].reverse().find((c) => c.messageId === toMessageId);
            if (!cp) {
                const jm = engine.journal.getMessage(toMessageId);
                if (jm && jm.sessionId === sessionId && jm.seq !== null) {
                    cp = [...checkpoints].reverse().find((c) => c.seq !== null && c.seq <= jm.seq);
                }
            }
            if (!cp) {
                // Never roll back to an unrelated checkpoint when the revert boundary cannot be mapped.
                engine.metrics.recordEvent("revert_checkpoint_unmatched", { sessionId, projectId, data: { to: toMessageId } });
                return;
            }
            const res = engine.checkpoints.rollback(cp.id);
            engine.metrics.recordEvent("revert_rollback", {
                sessionId,
                projectId,
                data: { checkpointId: cp.id, to: toMessageId, restored: res.restored, archived: res.archived },
            });
        };
        const handleEvent = (event) => {
            const type = typeof event?.type === "string" ? event.type : "";
            const data = (event?.data ?? {});
            if (!type)
                return;
            // Child (subagent) session tracking so the hooks can skip them cheaply.
            if (type === "session.created" || type === "session.updated") {
                const info = (data.info ?? data);
                const id = String(info?.id ?? data.sessionID ?? "");
                const parent = String(info?.parentID ?? data.parentID ?? "");
                if (id && parent && parent !== id) {
                    childSessionIds.add(id);
                    childCheckCache.set(id, true);
                }
                return;
            }
            if (type === "session.usage.updated") {
                lastUsageEventAt = Date.now();
                const sessionId = String(data.sessionID ?? "");
                if (!sessionId)
                    return;
                if (!usageTracker.has(sessionId)) {
                    // The plugin process may restart mid-session while OpenCode keeps cumulative usage in its own store.
                    // Seed the baseline from the last cumulative value recorded for this session so nothing is double counted.
                    try {
                        const row = engine.db.get("SELECT data_json FROM metric_events WHERE kind = 'request' AND session_id = ? ORDER BY id DESC LIMIT 1", sessionId);
                        if (row) {
                            const saved = JSON.parse(row.data_json);
                            const c = saved?.cumulative;
                            if (c && typeof c === "object") {
                                usageTracker.seed(sessionId, normalizeCumulativeUsage({
                                    tokens: { input: c.input, output: c.output, reasoning: c.reasoning, cache: { read: c.cacheRead, write: c.cacheWrite } },
                                    cost: c.cost,
                                }));
                            }
                        }
                    }
                    catch (err) {
                        logError("usage-baseline", err);
                    }
                }
                const delta = usageTracker.update(sessionId, { tokens: data.tokens, cost: data.cost });
                if (!delta.changed)
                    return;
                const model = lastModel.get(sessionId);
                engine.recordUsage({
                    sessionId,
                    projectId,
                    provider: model?.providerID ?? null,
                    model: model?.modelID ?? null,
                    usage: delta.usage,
                    kind: "request",
                    data: { reportedCostUsd: delta.costDelta, cumulative: delta.cumulative },
                });
                markProviderAccepted(sessionId);
                return;
            }
            if (type === "session.execution.succeeded") {
                const sessionId = String(data.sessionID ?? "");
                if (!sessionId)
                    return;
                const ids = engine.journal
                    .listMessages(sessionId)
                    .filter((m) => m.state === "in_flight" || m.state === "provider_accepted")
                    .map((m) => m.messageId);
                if (ids.length > 0)
                    engine.markProcessed(ids);
                return;
            }
            if (type === "session.execution.failed") {
                const sessionId = String(data.sessionID ?? "");
                if (!sessionId)
                    return;
                const err = data.error ?? {};
                const message = `${String(err.type ?? "execution_failed")}: ${String(err.message ?? "session execution failed")}`.slice(0, 500);
                const ids = engine.journal
                    .listMessages(sessionId)
                    .filter((m) => m.state === "in_flight" || m.state === "provider_accepted")
                    .map((m) => m.messageId);
                if (ids.length > 0)
                    engine.journal.markDeliveryUnknown(ids, message);
                return;
            }
            if (type === "session.execution.interrupted") {
                const sessionId = String(data.sessionID ?? "");
                if (!sessionId)
                    return;
                const message = `execution interrupted: ${String(data.reason ?? "unknown")}`;
                const ids = engine.journal
                    .listMessages(sessionId)
                    .filter((m) => m.state === "in_flight" || m.state === "provider_accepted")
                    .map((m) => m.messageId);
                if (ids.length > 0)
                    engine.journal.markDeliveryUnknown(ids, message);
                return;
            }
            if (type === "session.inbox.cancelled") {
                const inboxID = String(data.inboxID ?? "");
                if (inboxID)
                    engine.cancelMessage(inboxID);
                return;
            }
            if (type === "session.revert.committed") {
                const sessionId = String(data.sessionID ?? "");
                const to = String(data.to ?? "");
                if (sessionId && to)
                    rollbackForRevert(sessionId, to);
                return;
            }
            if (type === "session.forked") {
                const child = String(data.sessionID ?? "");
                const parent = String(data.parentID ?? "");
                if (child && parent && child !== parent) {
                    // Forks carry a parentID too but are user continuations: never treat them as children.
                    forkedSessionIds.add(child);
                    childSessionIds.delete(child);
                    childCheckCache.set(child, false);
                    engine.checkpoints.forkSession({ fromSessionId: parent, toSessionId: child, projectId });
                }
                return;
            }
        };
        try {
            if (typeof ctx?.event?.subscribe === "function") {
                const signal = abort.signal;
                void (async () => {
                    try {
                        for await (const event of ctx.event.subscribe({ signal })) {
                            try {
                                handleEvent(event);
                            }
                            catch (err) {
                                logError("event", err);
                            }
                        }
                    }
                    catch (err) {
                        if (!signal.aborted)
                            logError("event.subscribe", err);
                    }
                })();
            }
        }
        catch (err) {
            logError("event.subscribe", err);
        }
        return cleanup;
    },
};
export default plugin;
