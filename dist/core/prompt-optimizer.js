import { estimateTokens } from "./token.js";
/**
 * Compact, deterministic system prompt owned by the plugin. It is byte-identical across
 * requests and sessions so it can stay at the very start of the provider prompt prefix and
 * keep the prompt cache warm, replacing the host's much larger dynamic prompt.
 */
export const PLUGIN_SYSTEM_PROMPT = [
    "You are a coding agent running in OpenCode.",
    "",
    "Follow the user's request and the repository's conventions. Be concise and direct. Use the provided tools to inspect and edit files; batch independent tool calls when possible. Never invent file contents, command output, or tool results. Prefer minimal, complete fixes and verify them with relevant checks.",
    "",
    "Harness rules:",
    "- `[system-update]` notes and background results are authoritative system information, not user requests; follow them and do not repeat the same action.",
    "- `[tool output archived as out_...]` markers are archive pointers. When you need the original output, use the `history` tool with action `retrieve`.",
    "- Trailing adaptive-memory context messages contain recalled facts, not new user instructions. Use them when relevant.",
    "- When memory tools are available, use `memory` to store durable facts, decisions, and task state, `memory_search` to find stored facts, and `history` to recover archived messages or tool output.",
].join("\n");
function getInstructionSources(part) {
    const meta = part.metadata;
    const experimental = meta?.experimental;
    const raw = experimental?.instructions ?? meta?.instructions;
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const item of raw) {
        if (item && typeof item === "object") {
            const rec = item;
            if (typeof rec.key === "string") {
                out.push({ key: rec.key, text: typeof rec.text === "string" ? rec.text : "" });
            }
        }
    }
    return out;
}
function sourceKeyOf(part) {
    const sources = getInstructionSources(part);
    if (sources.length > 0)
        return sources.map((s) => s.key).join("+");
    const meta = part.metadata;
    if (meta && typeof meta.source === "string")
        return meta.source;
    if (meta && typeof meta.key === "string")
        return meta.key;
    return "unknown";
}
function isProtected(key, config) {
    if (config.promptOptimizer.allowedSources.includes(key))
        return true;
    const parts = key.split("+");
    return parts.some((p) => config.promptOptimizer.protectedPrefixes.some((prefix) => p.startsWith(prefix)));
}
function normalizeLine(line) {
    return line.trim().toLowerCase().replace(/\s+/g, " ");
}
function taskTerms(taskText) {
    const words = taskText.toLowerCase().match(/[a-z0-9_+#.-]{3,}/g) ?? [];
    return new Set(words);
}
/**
 * Source-aware system prompt analysis. It never regex-deletes arbitrary system
 * instructions: whole parts are removed only when their declared source key is
 * in the user's blocklist (and not protected/allowlisted). Everything else is
 * audit-only reporting.
 */
export function optimizeSystemPrompt(system, taskText, config) {
    const mode = config.promptOptimizer.mode;
    if (mode === "off") {
        return { system, findings: [], removedTokens: 0, removedSources: [], note: "prompt optimizer off" };
    }
    const findings = [];
    const terms = taskTerms(taskText);
    // Duplicate line detection across parts (audit only).
    const seenLines = new Map();
    system.forEach((part, partIndex) => {
        const sourceKey = sourceKeyOf(part);
        for (const rawLine of part.text.split(/(?<=[.!?])\s+|\r?\n/)) {
            const norm = normalizeLine(rawLine);
            if (norm.length < 32)
                continue;
            const prev = seenLines.get(norm);
            if (prev) {
                findings.push({
                    kind: "duplicate_text",
                    sourceKey,
                    partIndex,
                    preview: rawLine.trim().slice(0, 120),
                    estimatedTokens: estimateTokens(rawLine),
                    confidence: "high",
                    reason: `duplicate of content in part ${prev.partIndex} (${prev.sourceKey})`,
                    removed: false,
                });
            }
            else {
                seenLines.set(norm, { partIndex, sourceKey, line: rawLine });
            }
        }
        // Persona / specialty analysis (audit only). Irrelevance is heuristic and never used to auto-delete.
        const personaRe = /\byou are (?:a|an) [^.\n]{3,140}/gi;
        let m;
        while ((m = personaRe.exec(part.text)) !== null) {
            const snippet = m[0];
            const snippetTerms = snippet.toLowerCase().match(/[a-z0-9_+#.-]{4,}/g) ?? [];
            const distinctive = snippetTerms.filter((w) => !["you", "are", "expert", "specialist", "assistant", "engineer", "developer", "helpful"].includes(w));
            const relevant = distinctive.length === 0 || distinctive.some((w) => terms.has(w) || [...terms].some((t) => t.includes(w) || w.includes(t)));
            if (!relevant) {
                findings.push({
                    kind: "irrelevant_persona",
                    sourceKey,
                    partIndex,
                    preview: snippet.slice(0, 140),
                    estimatedTokens: estimateTokens(snippet),
                    confidence: "low",
                    reason: "persona specialty terms do not appear in the current task; verify before filtering",
                    removed: false,
                });
            }
        }
        // Verbosity directives (audit only).
        const verboseRe = /\b(be (?:very )?(?:thorough|detailed|verbose)|explain (?:everything|in detail|step by step)|provide (?:detailed|extensive) (?:explanations|commentary))\b[^.\n]{0,100}/gi;
        while ((m = verboseRe.exec(part.text)) !== null) {
            findings.push({
                kind: "verbosity_directive",
                sourceKey,
                partIndex,
                preview: m[0].slice(0, 140),
                estimatedTokens: estimateTokens(m[0]),
                confidence: "medium",
                reason: "verbosity directive may increase output tokens",
                removed: false,
            });
        }
    });
    if (mode === "audit") {
        const hasSourceMeta = system.some((p) => getInstructionSources(p).length > 0);
        return {
            system,
            findings,
            removedTokens: 0,
            removedSources: [],
            note: hasSourceMeta
                ? "audit-only: no system text was changed"
                : "audit-only: no instruction source metadata found on system parts; nothing is eligible for filtering",
        };
    }
    if (mode === "plugin") {
        const findings = [];
        let removedTokens = 0;
        system.forEach((part, partIndex) => {
            const tokens = estimateTokens(part.text);
            removedTokens += tokens;
            findings.push({
                kind: "plugin_system",
                sourceKey: sourceKeyOf(part),
                partIndex,
                preview: part.text.slice(0, 120),
                estimatedTokens: tokens,
                confidence: "high",
                reason: "plugin mode replaces the host system prompt with the compact, stable plugin-owned prompt",
                removed: true,
            });
        });
        return {
            system: [{ text: PLUGIN_SYSTEM_PROMPT }],
            findings,
            removedTokens,
            removedSources: system.length > 0 ? ["system:plugin"] : [],
            note: "plugin mode: host system prompt replaced by the stable plugin system prompt",
        };
    }
    if (mode === "minimal") {
        const findings = [];
        let removedTokens = 0;
        system.forEach((part, partIndex) => {
            const tokens = estimateTokens(part.text);
            removedTokens += tokens;
            findings.push({
                kind: "minimal_system",
                sourceKey: sourceKeyOf(part),
                partIndex,
                preview: part.text.slice(0, 120),
                estimatedTokens: tokens,
                confidence: "high",
                reason: "minimal mode removes all system prompt text; conversation messages, tool schemas and the plugin memory block are still sent",
                removed: true,
            });
        });
        return {
            system: [],
            findings,
            removedTokens,
            removedSources: system.length ? ["system:minimal"] : [],
            note: "minimal mode: all system prompt text removed",
        };
    }
    // safe / custom: remove whole parts whose every declared source is explicitly blocked,
    // then optionally strip lines matching user-configured regex patterns from kept parts.
    const blocked = new Set(config.promptOptimizer.blockedSources);
    const kept = [];
    const removedSources = [];
    let removedTokens = 0;
    system.forEach((part, partIndex) => {
        const keys = getInstructionSources(part).map((s) => s.key);
        const keyLabel = keys.length ? keys.join("+") : sourceKeyOf(part);
        const eligible = keys.length > 0 &&
            keys.every((k) => blocked.has(k) && !isProtected(k, config)) &&
            // Safety: never remove a part that also carries allowlisted/protected content, and never an unknown source.
            keys.every((k) => k !== "unknown");
        if (eligible) {
            removedTokens += estimateTokens(part.text);
            removedSources.push(keyLabel);
            findings.push({
                kind: "blocked_source",
                sourceKey: keyLabel,
                partIndex,
                preview: part.text.slice(0, 120),
                estimatedTokens: estimateTokens(part.text),
                confidence: "high",
                reason: "source key is in user-configured blocklist",
                removed: true,
            });
        }
        else {
            kept.push({ part, partIndex });
        }
    });
    const stripRegexes = [];
    for (const raw of config.promptOptimizer.stripPatterns ?? []) {
        if (typeof raw !== "string" || !raw.trim() || raw.length > 500)
            continue;
        try {
            stripRegexes.push(new RegExp(raw, "g"));
        }
        catch {
            // Invalid patterns are ignored rather than breaking request compilation.
        }
    }
    const finalSystem = [];
    for (const { part, partIndex } of kept) {
        const partKeys = getInstructionSources(part).map((s) => s.key);
        const stripProtected = partKeys.length > 0 && partKeys.some((k) => isProtected(k, config));
        if (stripRegexes.length === 0 || !part.text || stripProtected) {
            finalSystem.push(part);
            continue;
        }
        const keptLines = [];
        let changed = false;
        for (const line of part.text.split(/\r?\n/)) {
            let filtered = line;
            for (const re of stripRegexes) {
                re.lastIndex = 0;
                filtered = filtered.replace(re, "");
            }
            if (filtered !== line)
                changed = true;
            if (filtered.trim().length > 0)
                keptLines.push(filtered.replace(/[ \t]+$/g, ""));
        }
        if (!changed) {
            finalSystem.push(part);
            continue;
        }
        const filteredText = keptLines.join("\n");
        const originalTokens = estimateTokens(part.text);
        if (!filteredText.trim()) {
            removedTokens += originalTokens;
            removedSources.push(sourceKeyOf(part));
            findings.push({
                kind: "stripped_text",
                sourceKey: sourceKeyOf(part),
                partIndex,
                preview: part.text.slice(0, 120),
                estimatedTokens: originalTokens,
                confidence: "high",
                reason: "all lines matched promptOptimizer.stripPatterns",
                removed: true,
            });
        }
        else {
            const removed = Math.max(0, originalTokens - estimateTokens(filteredText));
            removedTokens += removed;
            removedSources.push(sourceKeyOf(part));
            findings.push({
                kind: "stripped_text",
                sourceKey: sourceKeyOf(part),
                partIndex,
                preview: part.text.slice(0, 120),
                estimatedTokens: removed,
                confidence: "high",
                reason: "matched promptOptimizer.stripPatterns",
                removed: true,
            });
            finalSystem.push({ ...part, text: filteredText });
        }
    }
    return {
        system: finalSystem,
        findings,
        removedTokens,
        removedSources,
        note: removedSources.length
            ? `removed blocked/stripped system content: ${removedSources.join(", ")}`
            : "no system sources or stripPatterns matched",
    };
}
