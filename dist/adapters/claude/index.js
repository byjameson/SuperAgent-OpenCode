/**
 * Claude Code adapter for SuperAgent.
 *
 * Claude plugins are not OpenCode plugins: Claude loads a manifest with MCP servers
 * and lifecycle hooks (JSON on stdin/stdout). This adapter therefore exposes:
 *  - `handleClaudeHook`: SessionStart/UserPromptSubmit/PreCompact/PostToolUse/Stop/SessionEnd;
 *  - `createClaudeMcpServer`: a stdio MCP tool server (`memory`, `memory_search`, `history`);
 *  - `writeClaudeMarketplace`: generates a local Claude plugin + marketplace folder.
 *
 * The core stays harness-agnostic; this module contains no Claude imports and all
 * failures are fail-open (a hook error never breaks the Claude session).
 */
import { statSync } from "node:fs";
import { isAbsolute, normalize, relative, resolve } from "node:path";
import { MemoryEngine } from "../../core/engine.js";
import { sha256 } from "../../core/ids.js";
import { MemoryToolService, MEMORY_TOOL_SCHEMAS } from "../../core/tools-service.js";
import { LoopGuardStore } from "../../core/loop-guard.js";
import { isProtectedToolName } from "../../core/context.js";
import { readNearestPackageVersion } from "../../core/version.js";
export const CLAUDE_ADAPTER_ID = "superagent-claude";
export const CLAUDE_ADAPTER_VERSION = readNearestPackageVersion(import.meta.url);
const SUPPORTED_MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
export function negotiateMcpProtocolVersion(requested) {
    return typeof requested === "string" && SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_MCP_PROTOCOL_VERSIONS[0];
}
export const CLAUDE_SESSION_META_KEY = "claude_session_context";
const MAX_TRACKED_FILE_BYTES = 2_000_000;
const MEMORY_USAGE_HINT = "Keep `memory` current (update/merge, never duplicate; maintain Goals/Subgoals and task progress; supersede/invalidate/archive obsolete, contradictory, or nonsense records instead of keeping them active). Use `memory_search` for records not shown, and `history` for original messages/archived tool output.";
export function claudeProjectId(projectDir) {
    const normalized = projectDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    return `dir_${sha256(normalized).slice(0, 16)}`;
}
export function buildClaudeMemoryContext(blockText) {
    return `<adaptive-memory>\n${blockText}\n${MEMORY_USAGE_HINT}\n</adaptive-memory>`;
}
function truncateText(text, max) {
    const limit = Math.max(1_000, max);
    if (text.length <= limit)
        return text;
    return `${text.slice(0, limit)}\n...[truncated ${text.length - limit} chars by SuperAgent archive limit]`;
}
function openClaudeEngine(env = process.env) {
    return new MemoryEngine({
        dataDir: env.ADAPTIVE_MEMORY_DIR || undefined,
        configPath: env.ADAPTIVE_MEMORY_CONFIG || undefined,
    });
}
function rememberSession(engine, sessionId, cwd, projectId) {
    try {
        engine.db.run("INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)", CLAUDE_SESSION_META_KEY, JSON.stringify({ sessionId, cwd, projectId, updatedAt: Date.now() }));
    }
    catch {
        // best-effort context for the separate MCP server process
    }
}
function jsonSafe(value) {
    if (typeof value === "string")
        return value;
    try {
        return JSON.stringify(value);
    }
    catch {
        return String(value);
    }
}
function toolResponseText(response) {
    if (typeof response === "string")
        return response;
    if (response && typeof response === "object") {
        const rec = response;
        if (typeof rec.stdout === "string")
            return [rec.stdout, typeof rec.stderr === "string" ? rec.stderr : ""].filter(Boolean).join("\n");
        if (typeof rec.text === "string")
            return rec.text;
        if (typeof rec.output === "string")
            return rec.output;
        if (typeof rec.content === "string")
            return rec.content;
        if (Array.isArray(rec.content)) {
            const parts = rec.content
                .map((p) => {
                if (typeof p === "string")
                    return p;
                if (p && typeof p === "object") {
                    const part = p;
                    if (typeof part.text === "string")
                        return part.text;
                }
                return "";
            })
                .filter(Boolean);
            if (parts.length)
                return parts.join("\n");
        }
        return jsonSafe(response);
    }
    return "";
}
function toolResponseIsError(response) {
    if (!response || typeof response !== "object")
        return false;
    const rec = response;
    return rec.isError === true || rec.is_error === true || rec.status === "error";
}
function extractFileCandidates(input) {
    const out = [];
    const push = (v) => {
        if (typeof v === "string" && v.trim())
            out.push(v.trim());
        else if (Array.isArray(v)) {
            for (const item of v)
                push(item);
        }
        else if (v && typeof v === "object") {
            const rec = v;
            for (const key of ["path", "filePath", "filepath", "file_path", "file", "filename", "target"])
                push(rec[key]);
        }
    };
    if (input && typeof input === "object") {
        const obj = input;
        for (const key of ["path", "filePath", "filepath", "file_path", "path", "file", "filename", "target"])
            push(obj[key]);
        for (const key of ["files", "paths", "filePaths", "file_paths"])
            push(obj[key]);
    }
    return [...new Set(out)].slice(0, 8);
}
function trackFilesFromInput(engine, projectId, projectDir, input) {
    for (const raw of extractFileCandidates(input)) {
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
            // best-effort tracking only
        }
    }
}
function memoryBlockOption(cfg) {
    return {
        maxTokens: cfg.memoryInjection.maxTokens,
        maxRecords: cfg.memoryInjection.maxRecords,
        minImportance: cfg.memoryInjection.minImportance,
        includeCategories: cfg.memoryInjection.includeCategories,
        autoRetrieveLimit: cfg.memoryInjection.autoRetrieveLimit,
        taskSelection: cfg.memoryInjection.taskSelection,
        focusedFallbackRecords: cfg.memoryInjection.focusedFallbackRecords,
    };
}
function buildClaudeCompactionInstructions(engine, cfg, projectId, sessionId, customInstructions) {
    const journal = engine.journal
        .listMessages(sessionId)
        .filter((m) => m.role === "user" && m.content.trim().length > 0 && m.state !== "cancelled");
    const recent = journal.slice(-5);
    const lastRequestText = recent.length ? recent[recent.length - 1].content : "";
    let blockText = "";
    if (cfg.memoryInjection.enabled) {
        const block = engine.retrieval.buildMemoryBlock({
            projectId,
            sessionId,
            branchId: sessionId,
            ...memoryBlockOption(cfg),
            taskSelection: "all",
            queryText: lastRequestText,
            now: Date.now(),
        });
        blockText = block.text;
    }
    const lines = [
        "[SuperAgent compaction instructions — preserve this durable state in the summary]",
        "Keep the structured memory, recent user requests, archived tool refs and open issues below in the compaction summary. Original messages and tool outputs stay in the lossless archive and are retrievable with the `history` tool.",
        "",
        blockText || "## Adaptive Memory (no records yet)",
    ];
    if (recent.length > 0) {
        lines.push("", "## Recent user requests (from the durable journal)");
        for (const m of recent) {
            lines.push(`- (seq ${m.seq}) ${m.content.replace(/\s+/g, " ").trim().slice(0, 300)}`);
        }
    }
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
    const issues = engine.verification.listIssues(projectId, "open").slice(0, 8);
    if (issues.length > 0) {
        lines.push("", "## Open memory verification issues");
        for (const issue of issues) {
            lines.push(`- [${issue.kind}]${issue.memoryId ? ` ${issue.memoryId}:` : ""} ${issue.detail.slice(0, 240)}`);
        }
    }
    if (customInstructions) {
        lines.push("", "## User custom compaction instructions", customInstructions.slice(0, 1000));
    }
    lines.push("", "## History and memory access", `- The archive holds ${engine.archive.sessionMessageCount(sessionId)} archived messages for this session. Use the \`history\` tool with action:"search" or action:"retrieve" and ref "tool:<id>"/"message:<id>" for original text.`, "- Use the `memory` tool to persist durable facts, decisions, constraints and task state; use `memory_search` for records not shown above.");
    const text = lines.join("\n");
    return text.length > 9500 ? `${text.slice(0, 9500)}\n...[truncated by SuperAgent PreCompact cap]` : text;
}
function compressedToolOutputNote(id, chars) {
    return `[SuperAgent archive note] Tool output (${chars} chars) was archived losslessly. Retrieve the full text with the history tool: action:"retrieve", ref:"tool:${id}". Use it when exact details are needed; do not re-run the tool unless the source changed.`;
}
function buildUpdatedToolOutput(tool, response, note) {
    if (tool.startsWith("mcp__"))
        return note;
    if (typeof response === "string")
        return note;
    if (response && typeof response === "object" && !Array.isArray(response)) {
        const rec = response;
        if (typeof rec.stdout === "string" || typeof rec.stderr === "string") {
            return { ...rec, stdout: note, stderr: "" };
        }
    }
    return undefined;
}
/**
 * Handles one Claude lifecycle hook event. The process is expected to read the
 * JSON event from stdin (see hook.ts) and print the returned `output` as JSON
 * (or `stdout` as plain text for PreCompact).
 */
export function handleClaudeHook(rawEvent, env = process.env) {
    const ev = rawEvent && typeof rawEvent === "object" ? rawEvent : null;
    if (!ev)
        return {};
    const eventName = String(ev.hook_event_name ?? "");
    const cwd = String(ev.cwd || process.cwd());
    const projectId = claudeProjectId(cwd);
    const sessionId = String(ev.session_id || "unknown");
    let engine;
    try {
        engine = openClaudeEngine(env);
        if (!engine.cfg.enabled)
            return {};
        const cfg = engine.cfg;
        rememberSession(engine, sessionId, cwd, projectId);
        if (eventName === "SessionStart") {
            if (!cfg.claude.injectMemoryOnCompact || String(ev.source || "") !== "compact")
                return {};
            if (!cfg.memoryInjection.enabled)
                return {};
            const block = engine.retrieval.buildMemoryBlock({
                projectId,
                sessionId,
                branchId: sessionId,
                ...memoryBlockOption(cfg),
                queryText: "",
                now: Date.now(),
            });
            if (!block.text)
                return {};
            return {
                output: {
                    hookSpecificOutput: {
                        hookEventName: "SessionStart",
                        additionalContext: buildClaudeMemoryContext(block.text),
                    },
                },
            };
        }
        if (eventName === "PreCompact") {
            if (!cfg.claude.compactInstructions)
                return {};
            const custom = typeof ev.custom_instructions === "string" ? ev.custom_instructions.trim() : "";
            return { stdout: buildClaudeCompactionInstructions(engine, cfg, projectId, sessionId, custom) };
        }
        if (eventName === "UserPromptSubmit") {
            const prompt = typeof ev.prompt === "string" ? ev.prompt : "";
            const turnId = String(ev.turn_id || "");
            const baseId = `claude:${sessionId}:${turnId || sha256(prompt).slice(0, 16)}`;
            let messageId = baseId;
            if (!turnId) {
                // Real Claude Code UserPromptSubmit payloads do not include turn_id. Use a
                // per-session suffix so repeated identical prompts are journaled separately,
                // while an explicit turn_id (if supplied by a host/wrapper) stays idempotent.
                try {
                    const existing = engine.journal.listMessages(sessionId);
                    let suffix = 2;
                    while (existing.some((m) => m.messageId === messageId)) {
                        messageId = `${baseId}:${suffix++}`;
                    }
                }
                catch {
                    // fall back to the base id if the journal lookup fails
                }
            }
            const res = engine.journalMessage({
                messageId,
                sessionId,
                projectId,
                role: "user",
                content: prompt,
                attachments: [],
                metadata: { source: "claude", turnId },
                delivery: "steer",
            });
            if (!res.duplicate) {
                engine.checkpoints.create({
                    sessionId,
                    projectId,
                    messageId,
                    seq: res.message.seq,
                    label: `before prompt: ${prompt.replace(/\s+/g, " ").slice(0, 80)}`,
                });
                engine.metrics.recordEvent("prompt_journaled", { sessionId, projectId, data: { seq: res.message.seq, chars: prompt.length, delivery: "steer" } });
            }
            else {
                engine.metrics.recordEvent("duplicate_message", { sessionId, projectId, data: { messageId } });
            }
            if (!cfg.memoryInjection.enabled)
                return {};
            const block = engine.retrieval.buildMemoryBlock({
                projectId,
                sessionId,
                branchId: sessionId,
                ...memoryBlockOption(cfg),
                queryText: prompt,
                now: Date.now(),
            });
            if (!block.text)
                return {};
            return {
                output: {
                    hookSpecificOutput: {
                        hookEventName: "UserPromptSubmit",
                        additionalContext: buildClaudeMemoryContext(block.text),
                    },
                },
            };
        }
        if (eventName === "PostToolUse") {
            const callId = String(ev.tool_use_id || "");
            const tool = String(ev.tool_name || "tool");
            // `history` (including MCP names like mcp__superagent__history) returns archive
            // reads. Re-archiving/compressing them duplicates storage and creates retrieve loops.
            const protectedTool = isProtectedToolName(tool, cfg.context.protectedToolOutputs ?? []);
            let archivedId = "";
            let archivedChars = 0;
            if (cfg.retention.archiveMessages && callId && !protectedTool) {
                const existing = engine.archive.findToolOutputByCallId(sessionId, callId);
                if (!existing) {
                    const content = toolResponseText(ev.tool_response);
                    if (content) {
                        const id = `out_${sha256(`${sessionId}|${callId}`).slice(0, 20)}`;
                        archivedId = id;
                        archivedChars = content.length;
                        engine.archive.archiveToolOutput({
                            id,
                            sessionId,
                            projectId,
                            tool,
                            callId,
                            messageId: null,
                            content: truncateText(content, cfg.retention.maxToolOutputBytes),
                            exitCode: toolResponseIsError(ev.tool_response) ? 1 : null,
                        });
                        engine.metrics.recordEvent("tool_output_archived", { sessionId, projectId, data: { tool, callId, bytes: content.length } });
                    }
                }
                else {
                    archivedId = existing.id;
                    archivedChars = existing.content.length;
                }
            }
            if (cfg.environment.trackToolFiles)
                trackFilesFromInput(engine, projectId, cwd, ev.tool_input);
            if (cfg.loopGuard.enabled) {
                const loopWarning = new LoopGuardStore(engine.db, cfg.loopGuard).recordToolCall(sessionId, tool, ev.tool_input);
                if (loopWarning) {
                    engine.metrics.recordEvent("loop_guard_warning", { sessionId, projectId, data: { kind: "tool", count: loopWarning.count, tool } });
                    const archiveHint = archivedId
                        ? ` The original output (${archivedChars} chars) is archived losslessly; retrieve it with the history tool: action:"retrieve", ref:"tool:${archivedId}".`
                        : "";
                    const updatedToolOutput = buildUpdatedToolOutput(tool, ev.tool_response, `${loopWarning.text}${archiveHint}`);
                    if (updatedToolOutput !== undefined) {
                        return {
                            output: {
                                hookSpecificOutput: {
                                    hookEventName: "PostToolUse",
                                    updatedToolOutput,
                                },
                            },
                        };
                    }
                }
            }
            if (cfg.claude.compressToolOutputs && archivedId && archivedChars > cfg.claude.compressToolOutputChars) {
                const note = compressedToolOutputNote(archivedId, archivedChars);
                const updatedToolOutput = buildUpdatedToolOutput(tool, ev.tool_response, note);
                if (updatedToolOutput !== undefined) {
                    return {
                        output: {
                            hookSpecificOutput: {
                                hookEventName: "PostToolUse",
                                updatedToolOutput,
                            },
                        },
                    };
                }
            }
            return {};
        }
        if (eventName === "Stop") {
            const turnId = String(ev.turn_id || "");
            try {
                const ids = engine.journal
                    .listMessages(sessionId)
                    .filter((m) => ["received", "queued", "in_flight", "provider_accepted", "failed", "delivery_unknown"].includes(m.state))
                    .map((m) => m.messageId);
                if (ids.length) {
                    const pending = engine.journal.listMessages(sessionId).filter((m) => ids.includes(m.messageId) && m.state !== "in_flight" && m.state !== "provider_accepted").map((m) => m.messageId);
                    if (pending.length)
                        engine.markInFlight(pending, `claude:${sessionId}:${turnId || "stop"}`);
                    engine.markProcessed(ids);
                }
            }
            catch {
                // journal state update is best-effort
            }
            return {};
        }
        if (eventName === "SessionEnd") {
            try {
                engine.verify(projectId);
            }
            catch {
                // verification is best-effort
            }
            return {};
        }
        return {};
    }
    catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        try {
            engine?.metrics.recordEvent("adapter_error", { sessionId, projectId, data: { where: `claude-hook:${eventName}`, message: message.slice(0, 500) } });
        }
        catch {
            // ignore metrics failure
        }
        return { warning: { where: `claude-hook:${eventName}`, message } };
    }
    finally {
        try {
            engine?.close();
        }
        catch {
            // ignore close failure
        }
    }
}
function readSessionContext(engine) {
    let stored;
    try {
        const row = engine.db.get("SELECT value FROM meta WHERE key = ?", CLAUDE_SESSION_META_KEY);
        if (row?.value)
            stored = JSON.parse(row.value);
    }
    catch {
        stored = undefined;
    }
    const cwd = typeof stored?.cwd === "string" && stored.cwd ? stored.cwd : process.cwd();
    const projectId = typeof stored?.projectId === "string" && stored.projectId ? stored.projectId : claudeProjectId(cwd);
    const sessionId = typeof stored?.sessionId === "string" && stored.sessionId ? stored.sessionId : null;
    return { sessionId, cwd, projectId, projectDir: cwd };
}
/**
 * Pure-ish MCP JSON-RPC request handler. `engine` is opened lazily for the
 * lifetime of the stdio server; `close()` releases it.
 */
export function createClaudeMcpServer(env = process.env) {
    let engine = null;
    let toolService = null;
    const getEngine = () => {
        if (!engine) {
            engine = openClaudeEngine(env);
            toolService = new MemoryToolService(engine);
        }
        return engine;
    };
    const toolContext = () => {
        const e = getEngine();
        const ctx = readSessionContext(e);
        return { projectId: ctx.projectId, sessionId: ctx.sessionId, branchId: ctx.sessionId ?? undefined, agent: "claude-code", projectDir: ctx.projectDir };
    };
    const executeTool = (name, input) => {
        getEngine();
        const ctx = toolContext();
        if (name === "memory")
            return toolService.memory(input, ctx);
        if (name === "memory_search")
            return toolService.memorySearch(input, ctx);
        if (name === "history")
            return toolService.history(input, ctx);
        return { content: JSON.stringify({ ok: false, error: `unknown tool: ${name}` }), isError: true };
    };
    const handle = (message) => {
        const msg = message && typeof message === "object" ? message : null;
        if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string")
            return null;
        const id = msg.id === undefined ? null : msg.id;
        const isNotification = msg.id === undefined;
        const params = (msg.params ?? {});
        const respond = (result) => (isNotification ? null : { jsonrpc: "2.0", id, result });
        const fail = (code, text) => (isNotification ? null : { jsonrpc: "2.0", id, error: { code, message: text } });
        try {
            if (msg.method === "initialize") {
                return respond({
                    protocolVersion: negotiateMcpProtocolVersion(params.protocolVersion),
                    capabilities: { tools: {} },
                    serverInfo: { name: CLAUDE_ADAPTER_ID, version: CLAUDE_ADAPTER_VERSION },
                });
            }
            if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled")
                return null;
            if (msg.method === "ping")
                return respond({});
            if (msg.method === "tools/list") {
                return respond({
                    tools: Object.values(MEMORY_TOOL_SCHEMAS).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
                });
            }
            if (msg.method === "tools/call") {
                const name = typeof params.name === "string" ? params.name : "";
                const args = params.arguments ?? {};
                const result = executeTool(name, args);
                return respond({ content: [{ type: "text", text: result.content }], isError: result.isError === true });
            }
            if (msg.method === "resources/list")
                return respond({ resources: [] });
            if (msg.method === "prompts/list")
                return respond({ prompts: [] });
            return fail(-32601, `method not found: ${msg.method}`);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            fail(-32603, message);
            return isNotification ? null : { jsonrpc: "2.0", id, error: { code: -32603, message } };
        }
    };
    const close = () => {
        try {
            engine?.close();
        }
        catch {
            // ignore
        }
        engine = null;
        toolService = null;
    };
    return { handle, close, executeTool };
}
