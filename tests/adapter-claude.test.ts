import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryEngine } from "../src/core/index.ts";
import { createClaudeMcpServer, handleClaudeHook, claudeProjectId } from "../src/adapters/claude/index.ts";
import { writeClaudePlugin } from "../src/adapters/claude/plugin.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

test("Claude Code hooks journal prompts, inject memory context, archive tool outputs and mark processed", () => {
  const root = mkdtempSync(join(tmpdir(), "am-claude-hooks-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(cwd, "file.txt"), "hello", "utf8");
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    const first = handleClaudeHook(
      { hook_event_name: "UserPromptSubmit", session_id: "s_claude", turn_id: "t1", cwd, prompt: "Remember the project uses Claude hooks." },
      env,
    );
    assert.equal(first.warning, undefined);
    assert.equal(first.output, undefined);

    const mcp = createClaudeMcpServer(env);
    try {
      const init = mcp.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      assert.equal((init?.result as any)?.serverInfo?.name, "superagent-claude");
      const inserted = mcp.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory",
          arguments: { ops: [{ op: "insert", record: { category: "Known Facts", content: "Claude Code uses lifecycle hooks.", importance: 0.9 } }] },
        },
      });
      const payload = JSON.parse((inserted?.result as any).content[0].text);
      assert.equal(payload.ok, true);
    } finally {
      mcp.close();
    }

    const second = handleClaudeHook(
      { hook_event_name: "UserPromptSubmit", session_id: "s_claude", turn_id: "t2", cwd, prompt: "What does Claude Code use?" },
      env,
    );
    const context = (second.output as any)?.hookSpecificOutput?.additionalContext as string;
    assert.match(context, /<adaptive-memory>/);
    assert.match(context, /Claude Code uses lifecycle hooks\./);

    const archived = handleClaudeHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_claude",
        turn_id: "t2",
        cwd,
        tool_name: "Bash",
        tool_use_id: "call_claude_1",
        tool_input: { path: "file.txt" },
        tool_response: { content: [{ type: "text", text: "tool output hello from claude" }] },
      },
      env,
    );
    assert.equal(archived.warning, undefined);

    const stopped = handleClaudeHook({ hook_event_name: "Stop", session_id: "s_claude", cwd, stop_hook_active: false }, env);
    assert.equal(stopped.warning, undefined);
    const ended = handleClaudeHook({ hook_event_name: "SessionEnd", session_id: "s_claude", cwd, reason: "other" }, env);
    assert.equal(ended.warning, undefined);
    const duplicate = handleClaudeHook({ hook_event_name: "UserPromptSubmit", session_id: "s_claude", turn_id: "t1", cwd, prompt: "Remember the project uses Claude hooks." }, env);
    assert.equal(duplicate.warning, undefined);

    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const messages = engine.journal.listMessages("s_claude");
      assert.equal(messages.length, 2);
      assert.ok(messages.every((m) => m.state === "processed"));
      assert.equal(engine.checkpoints.list("s_claude").length, 2);
      const record = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM memories WHERE project_id = ? AND status = 'active'", claudeProjectId(cwd));
      assert.equal(record?.c, 1);
      const toolRow = engine.db.get<{ id: string; tool: string; bytes: number }>("SELECT id, tool, bytes FROM tool_outputs WHERE session_id = 's_claude' AND call_id = 'call_claude_1'");
      assert.equal(toolRow?.tool, "Bash");
      assert.ok((toolRow?.bytes ?? 0) > 0);
      assert.ok(engine.db.get("SELECT 1 AS present FROM file_states WHERE project_id = ? AND path LIKE ?", claudeProjectId(cwd), "%file.txt"));
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Claude MCP server lists tools and executes memory_search/history", () => {
  const root = mkdtempSync(join(tmpdir(), "am-claude-mcp-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    handleClaudeHook({ hook_event_name: "UserPromptSubmit", session_id: "s_claude_mcp", turn_id: "t1", cwd, prompt: "Save the architecture note." }, env);
    handleClaudeHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_claude_mcp",
        cwd,
        tool_name: "read",
        tool_use_id: "call_mcp_1",
        tool_input: {},
        tool_response: { content: [{ type: "text", text: "ARCHIVE_SECRET_42" }] },
      },
      env,
    );
    const mcp = createClaudeMcpServer(env);
    try {
      const list = mcp.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const names = ((list?.result as any)?.tools ?? []).map((t: any) => t.name);
      assert.deepEqual(names.sort(), ["history", "memory", "memory_search"]);
      mcp.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory", arguments: { ops: [{ op: "insert", record: { category: "Architecture", content: "SQLite + FTS5 engine", importance: 0.8 } }] } },
      });
      const search = mcp.handle({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "memory_search", arguments: { query: "SQLite FTS5" } } });
      const searchPayload = JSON.parse((search?.result as any).content[0].text);
      assert.equal(searchPayload.ok, true);
      assert.ok(searchPayload.results.some((r: any) => r.content.includes("SQLite + FTS5 engine")));
      const history = mcp.handle({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "history", arguments: { action: "search", query: "ARCHIVE_SECRET_42" } } });
      const historyPayload = JSON.parse((history?.result as any).content[0].text);
      assert.equal(historyPayload.ok, true);
      assert.ok(historyPayload.results.length >= 1);
      assert.deepEqual(mcp.handle({ jsonrpc: "2.0", id: 5, method: "ping" })?.result, {});
      assert.equal(mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
    } finally {
      mcp.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Claude Code plugin generator writes manifest, marketplace, MCP, hooks and skill; hook CLI responds", () => {
  const root = mkdtempSync(join(tmpdir(), "am-claude-plugin-"));
  const dataDir = join(root, "data");
  const cwd = join(root, "proj");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  try {
    const generated = writeClaudePlugin(root, { version: "0.1.0" });
    assert.ok(existsSync(generated.manifestPath));
    assert.ok(existsSync(generated.marketplacePath));
    assert.ok(existsSync(generated.iconPath));
    assert.ok(readFileSync(generated.iconPath).length > 1000);
    const manifest = JSON.parse(readFileSync(generated.manifestPath, "utf8"));
    assert.equal(manifest.name, "superagent");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.license, "MIT");
    assert.equal(manifest.icon, "./.claude-plugin/icon.png");
    const marketplace = JSON.parse(readFileSync(generated.marketplacePath, "utf8"));
    assert.equal(marketplace.name, "superagent-marketplace");
    assert.ok(typeof marketplace.description === "string" && marketplace.description.length > 0);
    assert.equal(marketplace.plugins[0].source, "./");
    assert.equal("version" in marketplace.plugins[0], false);
    const mcp = JSON.parse(readFileSync(generated.mcpPath, "utf8"));
    assert.match(mcp.mcpServers.superagent.args[0], /\$\{CLAUDE_PLUGIN_ROOT\}\/dist\/adapters\/claude\/mcp-server\.js$/);
    const hooks = JSON.parse(readFileSync(generated.hooksPath, "utf8"));
    for (const event of ["SessionStart", "UserPromptSubmit", "PreCompact", "PostToolUse", "Stop", "SessionEnd"]) {
      assert.ok(Array.isArray(hooks.hooks[event]) && hooks.hooks[event].length > 0, `missing hook event ${event}`);
      assert.match(hooks.hooks[event][0].hooks[0].command, /CLAUDE_PLUGIN_ROOT.*adapters\/claude\/hook\.js/);
    }
    assert.ok(existsSync(join(root, "skills", "superagent-memory", "SKILL.md")));

    const hookScript = join(repoRoot, "src", "adapters", "claude", "hook.ts");
    const res = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", hookScript], {
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s_cli", turn_id: "t1", cwd, prompt: "Hello via Claude hook CLI" }),
      env: { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "");
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      assert.equal(engine.journal.getMessage("claude:s_cli:t1")?.content, "Hello via Claude hook CLI");
    } finally {
      engine.close();
    }
    const bad = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", hookScript], {
      input: "{not-json",
      env: { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(bad.status, 0);
    assert.equal(bad.stdout.trim(), "");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Claude PreCompact instructions, post-compact memory injection, and large tool-output compression", () => {
  const root = mkdtempSync(join(tmpdir(), "am-claude-compact-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    handleClaudeHook({ hook_event_name: "UserPromptSubmit", session_id: "s_claude_compact", turn_id: "t1", cwd, prompt: "Remember the project uses bun." }, env);
    const mcp = createClaudeMcpServer(env);
    try {
      mcp.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory", arguments: { ops: [{ op: "insert", record: { category: "Known Facts", content: "Compaction keeps structured memory.", importance: 0.9 } }] } },
      });
    } finally {
      mcp.close();
    }

    const pre = handleClaudeHook(
      { hook_event_name: "PreCompact", session_id: "s_claude_compact", cwd, trigger: "auto", custom_instructions: "keep the deploy code" },
      env,
    );
    assert.equal(pre.warning, undefined);
    assert.ok(typeof pre.stdout === "string");
    assert.match(pre.stdout!, /SuperAgent compaction instructions/);
    assert.match(pre.stdout!, /Compaction keeps structured memory\./);
    assert.match(pre.stdout!, /Remember the project uses bun\./);
    assert.match(pre.stdout!, /keep the deploy code/);
    assert.ok(pre.stdout!.length <= 10000);

    const compactStart = handleClaudeHook({ hook_event_name: "SessionStart", session_id: "s_claude_compact", cwd, source: "compact" }, env);
    const compactCtx = (compactStart.output as any)?.hookSpecificOutput?.additionalContext as string;
    assert.match(compactCtx, /<adaptive-memory>/);
    assert.match(compactCtx, /Compaction keeps structured memory\./);
    const normalStart = handleClaudeHook({ hook_event_name: "SessionStart", session_id: "s_claude_compact", cwd, source: "startup" }, env);
    assert.equal(normalStart.output, undefined);

    const big = "X".repeat(25_000);
    const bash = handleClaudeHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_claude_compact",
        turn_id: "t2",
        cwd,
        tool_name: "Bash",
        tool_use_id: "call_big_bash",
        tool_input: {},
        tool_response: { stdout: big, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
      },
      env,
    );
    const updated = (bash.output as any)?.hookSpecificOutput?.updatedToolOutput;
    assert.ok(updated && typeof updated.stdout === "string");
    assert.match(updated.stdout, /\[SuperAgent archive note\]/);
    assert.match(updated.stdout, /history/);
    assert.equal(updated.interrupted, false);
    assert.equal(updated.isImage, false);

    const mcpBig = handleClaudeHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_claude_compact",
        cwd,
        tool_name: "mcp__superagent__history",
        tool_use_id: "call_big_mcp",
        tool_input: {},
        tool_response: [{ type: "text", text: "Y".repeat(25_000) }],
      },
      env,
    );
    assert.equal(mcpBig.output, undefined, "history MCP output is protected and must not be re-archived/compressed");

    const bigStderr = handleClaudeHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_claude_compact",
        turn_id: "t2",
        cwd,
        tool_name: "Bash",
        tool_use_id: "call_big_stderr_bash",
        tool_input: { command: "print-stderr" },
        tool_response: { stdout: "", stderr: "E".repeat(25_000), interrupted: false, isImage: false, noOutputExpected: false },
      },
      env,
    );
    const updatedStderr = (bigStderr.output as any)?.hookSpecificOutput?.updatedToolOutput;
    assert.equal(typeof updatedStderr.stdout, "string");
    assert.match(updatedStderr.stdout, /\[SuperAgent archive note\]/);
    assert.equal(updatedStderr.stderr, "", "compressed tool output must not leave oversized stderr inline");

    const small = handleClaudeHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_claude_compact",
        cwd,
        tool_name: "Bash",
        tool_use_id: "call_small_bash",
        tool_input: {},
        tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
      },
      env,
    );
    assert.equal(small.output, undefined);

    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const row = engine.db.get<{ bytes: number; content: string }>("SELECT bytes, content FROM tool_outputs WHERE session_id = 's_claude_compact' AND call_id = 'call_big_bash'");
      assert.ok(row && row.bytes >= 25_000);
      assert.ok(row!.content.startsWith("XXXX"));
      const stderrRow = engine.db.get<{ content: string }>("SELECT content FROM tool_outputs WHERE session_id = 's_claude_compact' AND call_id = 'call_big_stderr_bash'");
      assert.ok(stderrRow && stderrRow.content.startsWith("EEEE"));
      const mcpRow = engine.db.get<{ c: number }>("SELECT 1 c FROM tool_outputs WHERE session_id = 's_claude_compact' AND call_id = 'call_big_mcp'");
      assert.equal(mcpRow, undefined, "protected history MCP output must not be archived again");
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Claude PreCompact hook CLI prints plain-text compaction instructions", () => {
  const root = mkdtempSync(join(tmpdir(), "am-claude-precompact-cli-"));
  const dataDir = join(root, "data");
  const cwd = join(root, "proj");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  try {
    const hookScript = join(repoRoot, "src", "adapters", "claude", "hook.ts");
    const res = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", hookScript], {
      input: JSON.stringify({ hook_event_name: "PreCompact", session_id: "s_pre_cli", cwd, trigger: "manual", custom_instructions: null }),
      env: { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /SuperAgent compaction instructions/);
    assert.equal(res.stdout.trim().startsWith("{"), false);
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Claude UserPromptSubmit without turn_id journals repeated identical prompts separately", () => {
  const root = mkdtempSync(join(tmpdir(), "am-claude-repeat-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    // Real Claude Code UserPromptSubmit input has no turn_id field.
    const event = {
      session_id: "s_claude_repeat",
      transcript_path: join(cwd, "transcript.jsonl"),
      cwd,
      permission_mode: "default",
      hook_event_name: "UserPromptSubmit",
      prompt: "Repeat this exact prompt.",
    };
    const first = handleClaudeHook(event, env);
    const second = handleClaudeHook(event, env);
    assert.equal(first.warning, undefined);
    assert.equal(second.warning, undefined);
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const messages = engine.journal.listMessages("s_claude_repeat");
      assert.equal(messages.length, 2);
      assert.ok(messages.every((m) => m.content === "Repeat this exact prompt."));
      assert.notEqual(messages[0].messageId, messages[1].messageId);
      assert.equal(engine.checkpoints.list("s_claude_repeat").length, 2);
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Claude PostToolUse loop guard warns on repeated identical tool calls", () => {
  const root = mkdtempSync(join(tmpdir(), "am-claude-loop-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    const call = (id: string) =>
      handleClaudeHook(
        {
          hook_event_name: "PostToolUse",
          session_id: "s_claude_loop",
          cwd,
          tool_name: "Bash",
          tool_use_id: id,
          tool_input: { command: "echo same" },
          tool_response: { stdout: "same", stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
        },
        env,
      );
    const first = call("loop_1");
    const second = call("loop_2");
    const third = call("loop_3");
    assert.equal(first.output, undefined);
    assert.equal(second.output, undefined);
    const updated = (third.output as any)?.hookSpecificOutput?.updatedToolOutput;
    assert.ok(updated && typeof updated.stdout === "string");
    assert.match(updated.stdout, /SuperAgent loop guard/);
    assert.match(updated.stdout, /"Bash"/);
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const warnings = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'loop_guard_warning'");
      assert.equal(warnings?.c, 1);
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
