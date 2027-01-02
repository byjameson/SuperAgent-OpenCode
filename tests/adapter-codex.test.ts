import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryEngine } from "../src/core/index.ts";
import { createCodexMcpServer, handleCodexHook, codexProjectId } from "../src/adapters/codex/index.ts";
import { writeCodexMarketplace } from "../src/adapters/codex/plugin.ts";
import { createClaudeMcpServer } from "../src/adapters/claude/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..");

test("Codex hooks journal prompts, inject memory context, archive tool outputs and mark processed", () => {
  const root = mkdtempSync(join(tmpdir(), "am-codex-hooks-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(cwd, "file.txt"), "hello", "utf8");
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    const first = handleCodexHook(
      { hook_event_name: "UserPromptSubmit", session_id: "s_codex", turn_id: "t1", cwd, prompt: "Remember the project uses hooks.", model: "gpt-6.2-sol", transcript_path: null },
      env,
    );
    assert.equal(first.warning, undefined);
    assert.equal(first.output, undefined);

    // Store a project fact through the MCP tool path.
    const mcp = createCodexMcpServer(env);
    try {
      const init = mcp.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      assert.equal((init?.result as any)?.serverInfo?.name, "superagent-codex");
      const inserted = mcp.handle({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "memory",
          arguments: { ops: [{ op: "insert", record: { category: "Known Facts", content: "Codex uses lifecycle hooks.", importance: 0.9 } }] },
        },
      });
      const payload = JSON.parse((inserted?.result as any).content[0].text);
      assert.equal(payload.ok, true);
    } finally {
      mcp.close();
    }

    const second = handleCodexHook(
      { hook_event_name: "UserPromptSubmit", session_id: "s_codex", turn_id: "t2", cwd, prompt: "What does Codex use?", model: "gpt-6.2-sol", transcript_path: null },
      env,
    );
    const context = (second.output as any)?.hookSpecificOutput?.additionalContext as string;
    assert.match(context, /<adaptive-memory>/);
    assert.match(context, /Codex uses lifecycle hooks\./);

    const archived = handleCodexHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_codex",
        turn_id: "t2",
        cwd,
        tool_name: "Bash",
        tool_use_id: "call_codex_1",
        tool_input: { path: "file.txt" },
        tool_response: { content: [{ type: "text", text: "tool output hello from codex" }] },
      },
      env,
    );
    assert.equal(archived.warning, undefined);

    const stopped = handleCodexHook({ hook_event_name: "Stop", session_id: "s_codex", turn_id: "t2", cwd }, env);
    assert.equal(stopped.warning, undefined);
    const ended = handleCodexHook({ hook_event_name: "SessionEnd", session_id: "s_codex", cwd, reason: "other" }, env);
    assert.equal(ended.warning, undefined);

    // Idempotent duplicate prompt delivery.
    const duplicate = handleCodexHook({ hook_event_name: "UserPromptSubmit", session_id: "s_codex", turn_id: "t1", cwd, prompt: "Remember the project uses hooks." }, env);
    assert.equal(duplicate.warning, undefined);

    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const messages = engine.journal.listMessages("s_codex");
      assert.equal(messages.length, 2);
      assert.ok(messages.every((m) => m.state === "processed"));
      assert.equal(engine.checkpoints.list("s_codex").length, 2);
      const record = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM memories WHERE project_id = ? AND status = 'active'", codexProjectId(cwd));
      assert.equal(record?.c, 1);
      const toolRow = engine.db.get<{ id: string; tool: string; bytes: number }>("SELECT id, tool, bytes FROM tool_outputs WHERE session_id = 's_codex' AND call_id = 'call_codex_1'");
      assert.equal(toolRow?.tool, "Bash");
      assert.ok((toolRow?.bytes ?? 0) > 0);
      assert.ok(engine.db.get("SELECT 1 AS present FROM file_states WHERE project_id = ? AND path LIKE ?", codexProjectId(cwd), "%file.txt"));
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Codex MCP server lists tools and executes memory_search/history", () => {
  const root = mkdtempSync(join(tmpdir(), "am-codex-mcp-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    handleCodexHook({ hook_event_name: "UserPromptSubmit", session_id: "s_mcp", turn_id: "t1", cwd, prompt: "Save the architecture note." }, env);
    handleCodexHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_mcp",
        cwd,
        tool_name: "read",
        tool_use_id: "call_mcp_1",
        tool_input: {},
        tool_response: { content: [{ type: "text", text: "ARCHIVE_SECRET_42" }] },
      },
      env,
    );
    const mcp = createCodexMcpServer(env);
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
      const ping = mcp.handle({ jsonrpc: "2.0", id: 5, method: "ping" });
      assert.deepEqual(ping?.result, {});
      const unknown = mcp.handle({ jsonrpc: "2.0", id: 6, method: "does/not/exist" });
      assert.equal(unknown?.error?.code, -32601);
      // Notifications never receive a response.
      assert.equal(mcp.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
    } finally {
      mcp.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Codex plugin generator writes a local marketplace and hook CLI responds", () => {
  const root = mkdtempSync(join(tmpdir(), "am-codex-plugin-"));
  const dataDir = join(root, "data");
  const cwd = join(root, "proj");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  try {
    const generated = writeCodexMarketplace(root, {
      dataDir,
      hookEntry: join(repoRoot, "src", "adapters", "codex", "hook.ts"),
      mcpEntry: join(repoRoot, "src", "adapters", "codex", "mcp-server.ts"),
      nodePath: process.execPath,
    });
    assert.ok(existsSync(generated.marketplacePath));
    const marketplace = JSON.parse(readFileSync(generated.marketplacePath, "utf8"));
    assert.equal(marketplace.name, "adaptive-local");
    assert.equal(marketplace.plugins[0].source.path, "./plugins/superagent");
    const manifest = JSON.parse(readFileSync(join(generated.pluginDir, ".codex-plugin", "plugin.json"), "utf8"));
    assert.equal(manifest.name, "superagent");
    assert.equal(manifest.mcpServers, "./.mcp.json");
    assert.equal(manifest.hooks, "./hooks/hooks.json");
    assert.equal(manifest.interface.composerIcon, "./assets/icon.png");
    assert.equal(manifest.interface.logo, "./assets/icon.png");
    const iconPath = join(generated.pluginDir, "assets", "icon.png");
    assert.ok(existsSync(iconPath));
    assert.ok(readFileSync(iconPath).length > 1000);
    const mcp = JSON.parse(readFileSync(join(generated.pluginDir, ".mcp.json"), "utf8"));
    assert.equal(mcp.mcpServers.adaptive_memory.env.ADAPTIVE_MEMORY_DIR, dataDir);
    const hooks = JSON.parse(readFileSync(join(generated.pluginDir, "hooks", "hooks.json"), "utf8"));
    const wrapperPath = join(generated.pluginDir, "hooks", "codex-hook.mjs");
    assert.ok(existsSync(wrapperPath));
    const wrapperText = readFileSync(wrapperPath, "utf8");
    assert.ok(wrapperText.includes(JSON.stringify(dataDir)));
    for (const event of ["SessionStart", "UserPromptSubmit", "PreCompact", "PostCompact", "PostToolUse", "Stop", "SessionEnd"]) {
      assert.ok(Array.isArray(hooks.hooks[event]) && hooks.hooks[event].length > 0, `missing hook event ${event}`);
      assert.match(hooks.hooks[event][0].hooks[0].command, /codex-hook\.mjs/);
    }
    // The generated wrapper pins ADAPTIVE_MEMORY_DIR itself (Codex hook env != .mcp.json env).
    const wrapperRun = spawnSync(process.execPath, [wrapperPath], {
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s_wrapper", turn_id: "t1", cwd, prompt: "Wrapper path journal" }),
      env: { ...process.env, ADAPTIVE_MEMORY_DIR: "" },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(wrapperRun.status, 0, wrapperRun.stderr);
    const wrapperEngine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      assert.equal(wrapperEngine.journal.getMessage("codex:s_wrapper:t1")?.content, "Wrapper path journal");
    } finally {
      wrapperEngine.close();
    }

    // Hook CLI wrapper: stdin JSON -> stdout JSON / fail-open behavior.
    const hookScript = join(repoRoot, "src", "adapters", "codex", "hook.ts");
    const res = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", hookScript], {
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s_cli", turn_id: "t1", cwd, prompt: "Hello via hook CLI" }),
      env: { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir },
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "");
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      assert.equal(engine.journal.getMessage("codex:s_cli:t1")?.content, "Hello via hook CLI");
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

test("Codex post-compact memory injection, compaction metrics, and large tool-output compression", () => {
  const root = mkdtempSync(join(tmpdir(), "am-codex-compact-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    handleCodexHook({ hook_event_name: "UserPromptSubmit", session_id: "s_codex_compact", turn_id: "t1", cwd, prompt: "Remember the project uses bun." }, env);
    const mcp = createCodexMcpServer(env);
    try {
      mcp.handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "memory", arguments: { ops: [{ op: "insert", record: { category: "Known Facts", content: "Codex compaction keeps structured memory.", importance: 0.9 } }] } },
      });
    } finally {
      mcp.close();
    }
    const pre = handleCodexHook({ hook_event_name: "PreCompact", session_id: "s_codex_compact", turn_id: "t1", cwd, trigger: "auto" }, env);
    assert.equal(pre.warning, undefined);
    const post = handleCodexHook({ hook_event_name: "PostCompact", session_id: "s_codex_compact", turn_id: "t1", cwd, trigger: "auto" }, env);
    assert.equal(post.warning, undefined);
    const start = handleCodexHook({ hook_event_name: "SessionStart", session_id: "s_codex_compact", cwd, source: "compact" }, env);
    const ctx = (start.output as any)?.hookSpecificOutput?.additionalContext as string;
    assert.match(ctx, /<adaptive-memory>/);
    assert.match(ctx, /Codex compaction keeps structured memory\./);
    const startup = handleCodexHook({ hook_event_name: "SessionStart", session_id: "s_codex_compact", cwd, source: "startup" }, env);
    assert.equal(startup.output, undefined);

    const big = "X".repeat(25_000);
    const bash = handleCodexHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_codex_compact",
        turn_id: "t2",
        cwd,
        tool_name: "Bash",
        tool_use_id: "call_codex_big",
        tool_input: {},
        tool_response: { stdout: big, stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
      },
      env,
    );
    const out = bash.output as any;
    assert.equal(out?.decision, "block");
    assert.match(out?.reason, /\[SuperAgent archive note\]/);
    assert.match(out?.reason, /not a failure/);
    assert.match(out?.reason, /history/);
    const hist = handleCodexHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_codex_compact",
        cwd,
        tool_name: "mcp__adaptive_memory__history",
        tool_use_id: "call_codex_hist",
        tool_input: {},
        tool_response: [{ type: "text", text: "Y".repeat(25_000) }],
      },
      env,
    );
    assert.equal(hist.output, undefined, "history MCP output is protected and must not be re-archived/compressed");
    const small = handleCodexHook(
      {
        hook_event_name: "PostToolUse",
        session_id: "s_codex_compact",
        cwd,
        tool_name: "Bash",
        tool_use_id: "call_codex_small",
        tool_input: {},
        tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false, noOutputExpected: false },
      },
      env,
    );
    assert.equal(small.output, undefined);

    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const row = engine.db.get<{ bytes: number; content: string }>("SELECT bytes, content FROM tool_outputs WHERE session_id = 's_codex_compact' AND call_id = 'call_codex_big'");
      assert.ok(row && row.bytes >= 25_000);
      assert.ok(row!.content.startsWith("XXXX"));
      const histRow = engine.db.get<{ c: number }>("SELECT 1 c FROM tool_outputs WHERE session_id = 's_codex_compact' AND call_id = 'call_codex_hist'");
      assert.equal(histRow, undefined, "protected history MCP output must not be archived again");
      const kinds = engine.db.all<{ kind: string }>("SELECT DISTINCT kind FROM metric_events");
      const names = kinds.map((k) => k.kind);
      assert.ok(names.includes("compaction_pre"));
      assert.ok(names.includes("compaction_post"));
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("Codex PostToolUse loop guard warns on repeated identical tool calls", () => {
  const root = mkdtempSync(join(tmpdir(), "am-codex-loop-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    const call = (id: string) =>
      handleCodexHook(
        {
          hook_event_name: "PostToolUse",
          session_id: "s_codex_loop",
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
    const out = third.output as any;
    assert.equal(out?.decision, "block");
    assert.match(out?.reason, /SuperAgent loop guard/);
    assert.match(out?.reason, /"Bash"/);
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

test("Codex UserPromptSubmit without turn_id journals repeated identical prompts separately", () => {
  const root = mkdtempSync(join(tmpdir(), "am-codex-repeat-"));
  const cwd = join(root, "proj");
  const dataDir = join(root, "data");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    const event = { hook_event_name: "UserPromptSubmit", session_id: "s_codex_repeat", cwd, prompt: "Repeat this exact Codex prompt." };
    const first = handleCodexHook(event, env);
    const second = handleCodexHook(event, env);
    assert.equal(first.warning, undefined);
    assert.equal(second.warning, undefined);
    const engine = new MemoryEngine({ dataDir, overrides: { queue: { recoverOnOpen: false } } });
    try {
      const messages = engine.journal.listMessages("s_codex_repeat");
      assert.equal(messages.length, 2);
      assert.ok(messages.every((m) => m.content === "Repeat this exact Codex prompt."));
      assert.notEqual(messages[0].messageId, messages[1].messageId);
      assert.equal(engine.checkpoints.list("s_codex_repeat").length, 2);
      const errors = engine.db.get<{ c: number }>("SELECT COUNT(*) c FROM metric_events WHERE kind = 'adapter_error'");
      assert.equal(errors?.c, 0);
    } finally {
      engine.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test("MCP stdio servers return JSON-RPC parse errors and negotiate supported protocol versions", () => {
  const root = mkdtempSync(join(tmpdir(), "am-mcp-proto-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const env = { ...process.env, ADAPTIVE_MEMORY_DIR: dataDir };
  try {
    for (const name of ["codex", "claude"]) {
      const server = name === "codex" ? createCodexMcpServer(env) : createClaudeMcpServer(env);
      try {
        const init = server.handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "9999-01-01" } });
        assert.equal((init?.result as any)?.protocolVersion, "2025-06-18");
        const initSupported = server.handle({ jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "2025-03-26" } });
        assert.equal((initSupported?.result as any)?.protocolVersion, "2025-03-26");
      } finally {
        server.close();
      }
    }
    for (const script of ["codex", "claude"]) {
      const mcpPath = join(repoRoot, "src", "adapters", script, "mcp-server.ts");
      const res = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", mcpPath], {
        input: "{not-json\n",
        env,
        encoding: "utf8",
        timeout: 30_000,
      });
      assert.equal(res.status, 0, res.stderr);
      const response = JSON.parse(res.stdout.trim().split(/\r?\n/)[0]);
      assert.equal(response.error?.code, -32700);
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
