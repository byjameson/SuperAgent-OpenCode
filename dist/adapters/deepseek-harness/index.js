/**
 * DeepSeek Harness (Node `@deepseek-ai/dsh`) Cordis plugin adapter.
 *
 * Kept structurally typed (`ctx: any`) and free of `@deepseek-ai/*` imports so
 * this package stays buildable without DSH installed and the core stays
 * harness-agnostic. The plugin registers:
 *  - the three memory tools (`memory`, `memory_search`, `history`) on `ctx.tools`;
 *  - a dynamic `systemPrompt.context` carrying the project memory block;
 *  - `session/event` listeners journaling prompts, checkpointing, archiving tool
 *    results and marking turn prompts processed.
 *
 * DSH plugin API: a Cordis plugin module exports `name`, `apply(ctx, config)`
 * (and optional `inject`); this module follows that contract.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { MemoryEngine } from "../../core/engine.js";
import { sha256 } from "../../core/ids.js";
import { MemoryToolService, MEMORY_TOOL_SCHEMAS } from "../../core/tools-service.js";
import { LoopGuardStore } from "../../core/loop-guard.js";
import { isProtectedToolName } from "../../core/context.js";
export const name = "superagent-dsh";
export const inject = [];
const MEMORY_USAGE_HINT = "Keep `memory` current (update/merge, never duplicate; maintain Goals/Subgoals and task progress; supersede/invalidate/archive obsolete, contradictory, or nonsense records instead of keeping them active). Use `memory_search` for records not shown, and `history` for original messages/archived tool output.";
function loopGuardInput(exec, text) {
    if (exec && typeof exec === "object") {
        for (const key of ["input", "args", "arguments", "parameters", "params"]) {
            if (exec[key] !== undefined)
                return exec[key];
        }
        const call = exec.call && typeof exec.call === "object" ? exec.call : null;
        if (call) {
            for (const key of ["input", "args", "arguments", "parameters", "params"]) {
                if (call[key] !== undefined)
                    return call[key];
            }
        }
    }
    return { output: String(text || "").slice(0, 4000) };
}
function appendLoopWarning(decision, content, text, warning) {
    if (!decision || typeof decision !== "object")
        return decision;
    const base = Array.isArray(decision.content)
        ? decision.content
        : Array.isArray(content)
            ? content
            : text
                ? [{ type: "text", text }]
                : [];
    return { ...decision, content: [...base, { type: "text", text: `\n${warning}` }] };
}
export function dshProjectId(projectDir) {
    const normalized = projectDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    return `dir_${sha256(normalized).slice(0, 16)}`;
}
function defaultDshDataDir() {
    const home = process.env.DSH_HOME || join(homedir(), ".dsh");
    const current = join(home, "superagent");
    if (!existsSync(current)) {
        const legacy = join(home, "adaptive-memory");
        if (existsSync(legacy))
            return legacy;
    }
    return current;
}
function truncateText(text, max) {
    const limit = Math.max(1_000, max);
    if (text.length <= limit)
        return text;
    return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars by SuperAgent archive limit]`;
}
function buildMemoryContext(blockText) {
    return `<adaptive-memory>\n${blockText}\n${MEMORY_USAGE_HINT}\n</adaptive-memory>`;
}
/**
 * DSH 0.4 injects plugin-owned context (workspace instructions, runtime
 * snapshots, catalogs, ...) as user-role messages whose `source.kind` is the
 * producing plugin rather than `"user"`. Only real user prompts belong in the
 * journal; older DSH versions that omit `source` are filtered by their
 * `<system-reminder>` frame instead.
 */
function isSyntheticUserMessage(msg, text) {
    const source = msg && typeof msg === "object" ? msg.source : undefined;
    const kind = source && typeof source === "object" ? source.kind : undefined;
    if (typeof kind === "string" && kind.length > 0)
        return kind !== "user";
    return /^\s*<system-reminder(?:\s[^>]*)?>[\s\S]*<\/system-reminder>\s*$/i.test(text);
}
function extractText(content) {
    if (typeof content === "string")
        return content;
    if (Array.isArray(content)) {
        return content
            .map((item) => {
            if (typeof item === "string")
                return item;
            if (item && typeof item === "object") {
                const rec = item;
                if (typeof rec.text === "string")
                    return rec.text;
                if (typeof rec.content === "string")
                    return rec.content;
                if (Array.isArray(rec.content))
                    return extractText(rec.content);
            }
            return "";
        })
            .filter(Boolean)
            .join("\n");
    }
    if (content && typeof content === "object") {
        const rec = content;
        if (typeof rec.text === "string")
            return rec.text;
        if (typeof rec.content === "string")
            return rec.content;
        if (Array.isArray(rec.content))
            return extractText(rec.content);
    }
    return "";
}
function toolCallContextFromExec(exec, fallback) {
    const agent = exec?.agent ?? exec?.caller ?? exec;
    const session = agent?.session ?? exec?.session;
    const cwd = session?.header?.cwd ?? session?.meta?.cwd ?? agent?.cwd ?? exec?.cwd ?? fallback.projectDir;
    const sessionId = typeof session?.id === "string" ? session.id : typeof exec?.sessionId === "string" ? exec.sessionId : null;
    return {
        projectId: fallback.projectIdFor(cwd),
        sessionId,
        branchId: sessionId ?? undefined,
        agent: "deepseek-harness",
        projectDir: cwd ? resolve(cwd) : fallback.projectDir,
    };
}
function toolDefinition(key, service, fallback) {
    const schema = MEMORY_TOOL_SCHEMAS[key];
    return {
        name: schema.name,
        description: schema.description,
        parameters: schema.inputSchema,
        output: {
            schema: { type: "string" },
            render(_args, value) {
                return [{ type: "text", text: String(value) }];
            },
        },
        async execute(args, exec) {
            const ctx = toolCallContextFromExec(exec, fallback);
            let result;
            if (key === "memory")
                result = service.memory(args, ctx);
            else if (key === "memory_search")
                result = service.memorySearch(args, ctx);
            else
                result = service.history(args, ctx);
            if (result.isError)
                throw new Error(result.content);
            return result.content;
        },
    };
}
function markSessionProcessed(engine, sessionId) {
    const messages = engine.journal.listMessages(sessionId);
    const ids = messages
        .filter((m) => ["received", "queued", "in_flight", "provider_accepted", "failed", "delivery_unknown"].includes(m.state))
        .map((m) => m.messageId);
    if (!ids.length)
        return;
    const needInFlight = messages.filter((m) => ids.includes(m.messageId) && m.state !== "in_flight" && m.state !== "provider_accepted").map((m) => m.messageId);
    if (needInFlight.length)
        engine.markInFlight(needInFlight, `dsh:${sessionId}:turn-end`);
    engine.markProcessed(ids);
}
/**
 * Cordis plugin entrypoint. `ctx` is the DSH/Cordis context (structurally
 * typed to avoid a hard harness dependency).
 */
export function apply(ctx, rawConfig = {}) {
    const config = rawConfig && typeof rawConfig === "object" ? rawConfig : {};
    const dataDir = config.dataDir || process.env.ADAPTIVE_MEMORY_DIR || defaultDshDataDir();
    const configPath = config.configPath || process.env.ADAPTIVE_MEMORY_CONFIG || undefined;
    const projectDir = resolve(config.projectDir || process.env.ADAPTIVE_MEMORY_PROJECT_DIR || process.cwd());
    const explicitProjectId = typeof config.projectId === "string" && config.projectId.trim() ? config.projectId.trim() : null;
    const projectIdFor = (cwd) => explicitProjectId ?? dshProjectId(cwd ? resolve(cwd) : projectDir);
    const projectId = projectIdFor(projectDir);
    let engine;
    try {
        engine = new MemoryEngine({ dataDir, configPath });
    }
    catch {
        return;
    }
    const activeEngine = engine;
    const service = new MemoryToolService(activeEngine);
    const loopGuard = new LoopGuardStore(activeEngine.db, activeEngine.cfg.loopGuard);
    const fallback = { projectDir, projectId, projectIdFor };
    const toolNamesByCall = new Map();
    const callKey = (sessionId, callId) => `${sessionId}|${callId}`;
    const logAdapterError = (where, err, sessionId = null) => {
        try {
            const message = err instanceof Error ? err.message : String(err);
            activeEngine.metrics.recordEvent("adapter_error", { sessionId, projectId, data: { where: `deepseek-harness:${where}`, message: message.slice(0, 500) } });
        }
        catch {
            // ignore metrics failures
        }
    };
    if (typeof ctx?.effect === "function") {
        ctx.effect(() => () => {
            try {
                activeEngine.close();
            }
            catch {
                // ignore close errors
            }
        });
    }
    // Register tools when the tool registry is composed.
    const registerTools = (toolsCtx) => {
        try {
            if (!toolsCtx?.tools || typeof toolsCtx.tools.register !== "function")
                return;
            for (const key of ["memory", "memory_search", "history"]) {
                const def = toolDefinition(key, service, fallback);
                const disposer = toolsCtx.tools.register(def);
                if (typeof disposer !== "function" && typeof ctx?.effect === "function") {
                    // The registry usually registers its own Cordis effect; this fallback keeps manual hosts easy.
                }
            }
        }
        catch (err) {
            logAdapterError("tools.register", err);
        }
    };
    if (typeof ctx?.inject === "function")
        ctx.inject(["tools"], registerTools);
    else
        registerTools(ctx);
    // Inject a bounded project memory block into every dynamic prompt assembly.
    const registerContext = (promptCtx) => {
        try {
            if (!promptCtx?.systemPrompt || typeof promptCtx.systemPrompt.context !== "function")
                return;
            promptCtx.systemPrompt.context({
                name: "adaptive-memory",
                order: 150,
                text: (promptContext) => {
                    try {
                        if (!activeEngine.cfg.memoryInjection.enabled)
                            return "";
                        const promptCwd = typeof promptContext?.session?.header?.cwd === "string"
                            ? promptContext.session.header.cwd
                            : typeof promptContext?.session?.meta?.cwd === "string"
                                ? promptContext.session.meta.cwd
                                : undefined;
                        const b = activeEngine.retrieval.buildMemoryBlock({
                            projectId: projectIdFor(promptCwd),
                            sessionId: null,
                            maxTokens: activeEngine.cfg.memoryInjection.maxTokens,
                            maxRecords: activeEngine.cfg.memoryInjection.maxRecords,
                            minImportance: activeEngine.cfg.memoryInjection.minImportance,
                            includeCategories: activeEngine.cfg.memoryInjection.includeCategories,
                            autoRetrieveLimit: activeEngine.cfg.memoryInjection.autoRetrieveLimit,
                            taskSelection: activeEngine.cfg.memoryInjection.taskSelection,
                            focusedFallbackRecords: activeEngine.cfg.memoryInjection.focusedFallbackRecords,
                            now: Date.now(),
                        });
                        return b.text ? buildMemoryContext(b.text) : "";
                    }
                    catch (err) {
                        logAdapterError("context", err);
                        return "";
                    }
                },
            });
        }
        catch (err) {
            logAdapterError("systemPrompt.context", err);
        }
    };
    if (typeof ctx?.inject === "function")
        ctx.inject(["systemPrompt"], registerContext);
    else
        registerContext(ctx);
    // Compress very large tool results in-flight via tools/post-execute (original stays in the lossless archive).
    if (typeof ctx?.on === "function") {
        try {
            ctx.on("tools/post-execute", async (exec, result, next) => {
                const decision = await next();
                try {
                    const content = Array.isArray(decision?.content) ? decision.content : result?.content;
                    const text = extractText(content);
                    const tool = typeof exec?.name === "string" ? exec.name : "tool";
                    const tctx = toolCallContextFromExec(exec, fallback);
                    const callId = typeof exec?.callId === "string" ? exec.callId : "";
                    if (tctx.sessionId && callId)
                        toolNamesByCall.set(callKey(tctx.sessionId, callId), tool);
                    const warning = tctx.sessionId ? loopGuard.recordToolCall(tctx.sessionId, tool, loopGuardInput(exec, text)) : null;
                    if (warning) {
                        try {
                            activeEngine.metrics.recordEvent("loop_guard_warning", {
                                sessionId: tctx.sessionId,
                                projectId: tctx.projectId,
                                data: { kind: "tool", count: warning.count, tool },
                            });
                        }
                        catch {
                            // metrics are best-effort
                        }
                    }
                    // history retrieve/search results are explicit on-demand archive reads. Compressing them
                    // again causes a retrieve -> recompress -> retrieve loop (same protection as OpenCode).
                    const isProtected = isProtectedToolName(tool, activeEngine.cfg.context.protectedToolOutputs ?? []);
                    if (!activeEngine.cfg.dsh.compressToolOutputs || isProtected || !decision || decision.kind !== "accept") {
                        return warning ? appendLoopWarning(decision, content, text, warning.text) : decision;
                    }
                    if (!text || text.length <= activeEngine.cfg.dsh.compressToolOutputChars) {
                        return warning ? appendLoopWarning(decision, content, text, warning.text) : decision;
                    }
                    if (!callId || !tctx.sessionId) {
                        return warning ? appendLoopWarning(decision, content, text, warning.text) : decision;
                    }
                    let id = "";
                    const existing = activeEngine.archive.findToolOutputByCallId(tctx.sessionId, callId);
                    if (existing)
                        id = existing.id;
                    else {
                        id = `out_${sha256(`${tctx.sessionId}|${callId}`).slice(0, 20)}`;
                        activeEngine.archive.archiveToolOutput({
                            id,
                            sessionId: tctx.sessionId,
                            projectId: tctx.projectId,
                            tool,
                            callId,
                            messageId: null,
                            content: truncateText(text, activeEngine.cfg.retention.maxToolOutputBytes),
                            exitCode: result?.isError ? 1 : null,
                        });
                        activeEngine.metrics.recordEvent("tool_output_archived", { sessionId: tctx.sessionId, projectId: tctx.projectId, data: { tool, callId, bytes: text.length } });
                    }
                    const note = `[SuperAgent archive note] Tool output (${text.length} chars) was archived losslessly. Retrieve the full text with the history tool: action:"retrieve", ref:"tool:${id}". Use it when exact details are needed; do not re-run the tool unless the source changed.${warning ? `\n\n${warning.text}` : ""}`;
                    return { ...decision, content: [{ type: "text", text: note }] };
                }
                catch (err) {
                    logAdapterError("tools.post-execute", err, typeof exec?.agent?.session?.id === "string" ? exec.agent.session.id : null);
                    return decision;
                }
            });
        }
        catch (err) {
            logAdapterError("ctx.on(tools/post-execute)", err);
        }
    }
    // Journal prompts / archive tool outputs / close turn state from session events.
    const onSessionEvent = (session, event) => {
        try {
            const sessionId = typeof session?.id === "string" ? session.id : "";
            if (!sessionId || !event || typeof event !== "object")
                return;
            const cwd = typeof session?.header?.cwd === "string"
                ? session.header.cwd
                : typeof session?.meta?.cwd === "string"
                    ? session.meta.cwd
                    : projectDir;
            const sessProjectId = projectIdFor(cwd);
            if (event.type === "tool/call") {
                const callId = typeof event.data?.callId === "string" ? event.data.callId : "";
                const toolName = typeof event.data?.name === "string" ? event.data.name : "";
                if (callId && toolName)
                    toolNamesByCall.set(callKey(sessionId, callId), toolName);
                return;
            }
            if (event.type === "user/message") {
                const msg = event.data ?? {};
                const text = extractText(msg.content ?? msg);
                if (!text.trim())
                    return;
                if (isSyntheticUserMessage(msg, text))
                    return;
                const messageId = typeof msg.id === "string" && msg.id ? msg.id : `dsh:${sessionId}:${event.seq ?? event.time ?? sha256(text).slice(0, 16)}`;
                const res = activeEngine.journalMessage({
                    messageId,
                    sessionId,
                    projectId: sessProjectId,
                    role: "user",
                    content: text,
                    attachments: [],
                    metadata: { source: "deepseek-harness", seq: event.seq },
                    delivery: "steer",
                });
                if (!res.duplicate) {
                    activeEngine.checkpoints.create({
                        sessionId,
                        projectId: sessProjectId,
                        messageId,
                        seq: res.message.seq,
                        label: `before prompt: ${text.replace(/\s+/g, " ").slice(0, 80)}`,
                    });
                    activeEngine.metrics.recordEvent("prompt_journaled", { sessionId, projectId: sessProjectId, data: { seq: res.message.seq, chars: text.length, delivery: "steer" } });
                }
                return;
            }
            if (event.type === "tool/result") {
                const msg = event.data?.message ?? {};
                const callId = typeof msg?.source?.callId === "string" ? msg.source.callId : typeof event.data?.callId === "string" ? event.data.callId : "";
                if (!callId)
                    return;
                const content = extractText(msg.content ?? event.data?.content ?? event.data);
                if (!content)
                    return;
                const key = callKey(sessionId, callId);
                const toolName = String(event.data?.name ??
                    event.data?.tool ??
                    msg?.source?.name ??
                    msg?.source?.tool ??
                    msg?.name ??
                    toolNamesByCall.get(key) ??
                    "tool");
                toolNamesByCall.delete(key);
                if (isProtectedToolName(toolName, activeEngine.cfg.context.protectedToolOutputs ?? []))
                    return;
                const id = `out_${sha256(`${sessionId}|${callId}`).slice(0, 20)}`;
                if (!activeEngine.archive.findToolOutputByCallId(sessionId, callId)) {
                    const isError = event.data?.error !== undefined || msg?.isError === true;
                    activeEngine.archive.archiveToolOutput({
                        id,
                        sessionId,
                        projectId: sessProjectId,
                        tool: toolName,
                        callId,
                        messageId: typeof msg.id === "string" ? msg.id : null,
                        content: truncateText(content, activeEngine.cfg.retention.maxToolOutputBytes),
                        exitCode: isError ? 1 : null,
                    });
                    activeEngine.metrics.recordEvent("tool_output_archived", { sessionId, projectId: sessProjectId, data: { tool: toolName, callId, bytes: content.length } });
                }
                return;
            }
            if (event.type === "turn/end") {
                markSessionProcessed(activeEngine, sessionId);
            }
        }
        catch (err) {
            logAdapterError("session/event", err, typeof session?.id === "string" ? session.id : null);
        }
    };
    if (typeof ctx?.on === "function") {
        try {
            ctx.on("session/event", onSessionEvent);
        }
        catch (err) {
            logAdapterError("ctx.on(session/event)", err);
        }
    }
}
export default { name, inject, apply };
