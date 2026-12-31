import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, deepMerge } from "../src/core/config.ts";
import { optimizeSystemPrompt, PLUGIN_SYSTEM_PROMPT } from "../src/core/prompt-optimizer.ts";
import type { SystemPartLike } from "../src/core/types.ts";

const parts: SystemPartLike[] = [
  {
    text: "You are an OpenCode coding agent. Follow the tool protocol. Be precise and safe.",
    metadata: { experimental: { instructions: [{ key: "core/base", text: "base" }] } },
  },
  {
    text: "You are a PyTorch expert who specializes in CUDA kernel optimization for tensor cores.",
    metadata: { experimental: { instructions: [{ key: "agent/pytorch-expert", text: "persona" }] } },
  },
  {
    text: "Project rules: always write tests for new code. Always write tests for new code. Always write tests for new code. " + "x".repeat(80),
    metadata: { experimental: { instructions: [{ key: "project/instructions", text: "project" }] } },
  },
  {
    text: "You are a senior Rust engineer. Use tools carefully. " + "This repeated sentence appears in multiple prompts and should be long enough to detect. ".repeat(1),
    metadata: { experimental: { instructions: [{ key: "agent/rust", text: "persona" }] } },
  },
  {
    text: "Be very thorough and explain everything step by step in detail.",
    metadata: { experimental: { instructions: [{ key: "agent/verbose", text: "v" }] } },
  },
];

test("prompt optimizer off mode changes nothing", () => {
  const cfg = deepMerge(defaultConfig(), { promptOptimizer: { mode: "off", blockedSources: ["agent/verbose"], allowedSources: [], protectedPrefixes: ["core/"] } });
  const res = optimizeSystemPrompt(parts, "Fix the parser bug in TypeScript", cfg);
  assert.equal(res.system.length, parts.length);
  assert.equal(res.findings.length, 0);
  assert.equal(res.removedTokens, 0);
});

test("audit mode reports removable candidates but modifies nothing", () => {
  const cfg = deepMerge(defaultConfig(), { promptOptimizer: { mode: "audit", blockedSources: ["agent/verbose"], allowedSources: [], protectedPrefixes: ["core/"] } });
  const res = optimizeSystemPrompt(parts, "Fix the parser bug in TypeScript", cfg);
  assert.equal(res.system.length, parts.length);
  assert.equal(res.removedTokens, 0);
  const kinds = new Set(res.findings.map((f) => f.kind));
  assert.ok(kinds.has("irrelevant_persona"));
  assert.ok(kinds.has("duplicate_text"));
  assert.ok(kinds.has("verbosity_directive"));
  assert.ok(res.findings.every((f) => f.removed === false));
  // irrelevant persona finding is low confidence and only a suggestion
  const persona = res.findings.find((f) => f.kind === "irrelevant_persona")!;
  assert.equal(persona.confidence, "low");
});

test("safe/custom mode only removes explicitly blocked, non-protected, source-tagged parts", () => {
  const cfg = deepMerge(defaultConfig(), { promptOptimizer: { mode: "custom", blockedSources: ["agent/verbose", "core/base", "project/instructions"], allowedSources: ["project/instructions"], protectedPrefixes: ["core/"] } });
  const res = optimizeSystemPrompt(parts, "Fix the TypeScript parser bug", cfg);
  // agent/verbose removed; core/base protected; project/instructions allowlisted; unknown source not touched
  assert.equal(res.system.length, parts.length - 1);
  assert.deepEqual(res.removedSources, ["agent/verbose"]);
  assert.ok(res.removedTokens > 0);
  assert.ok(!res.system.some((p) => p.text.includes("Be very thorough")));
  assert.ok(res.system.some((p) => p.text.includes("PyTorch"))); // persona is NOT auto-removed
});

test("safe mode never removes parts without instruction source metadata or with unknown keys", () => {
  const cfg = deepMerge(defaultConfig(), { promptOptimizer: { mode: "safe", blockedSources: ["unknown", "agent/x"], allowedSources: [], protectedPrefixes: ["core/"] } });
  const noMeta: SystemPartLike[] = [{ text: "Important unlabeled harness instruction." }, { text: "You are a PyTorch expert.", metadata: { source: "unknown" } }];
  const res = optimizeSystemPrompt(noMeta, "Fix TypeScript", cfg);
  assert.equal(res.system.length, 2);
  assert.equal(res.removedTokens, 0);
});

test("audit mode is the default and preserves the host system prompt", () => {
  const cfg = defaultConfig();
  assert.equal(cfg.promptOptimizer.mode, "audit");
  const res = optimizeSystemPrompt(parts, "Fix the parser bug in TypeScript", cfg);
  assert.equal(res.system.length, parts.length);
  assert.deepEqual(res.system.map((p) => p.text), parts.map((p) => p.text));
  assert.equal(res.removedTokens, 0);
  assert.ok(res.findings.every((f) => f.removed === false));
});

test("plugin mode replaces the host system prompt with the stable plugin prompt", () => {
  const cfg = deepMerge(defaultConfig(), { promptOptimizer: { mode: "plugin" } });
  const res = optimizeSystemPrompt(parts, "Fix the parser bug in TypeScript", cfg);
  assert.equal(res.system.length, 1);
  assert.equal(res.system[0].text, PLUGIN_SYSTEM_PROMPT);
  assert.equal(res.system[0].text, optimizeSystemPrompt(parts, "Different task", cfg).system[0].text);
  assert.ok(res.removedTokens > 0);
  assert.ok(res.findings.some((f) => f.kind === "plugin_system" && f.removed === true));
  assert.deepEqual(res.removedSources, ["system:plugin"]);
  assert.equal(res.note, "plugin mode: host system prompt replaced by the stable plugin system prompt");
});

test("minimal mode removes all system prompt text", () => {
  const cfg = deepMerge(defaultConfig(), { promptOptimizer: { mode: "minimal" } });
  const res = optimizeSystemPrompt(parts, "Fix the parser bug in TypeScript", cfg);
  assert.equal(res.system.length, 0);
  assert.ok(res.removedTokens > 0);
  assert.ok(res.findings.some((f) => f.kind === "minimal_system" && f.removed === true));
  assert.deepEqual(res.removedSources, ["system:minimal"]);
  assert.equal(res.note, "minimal mode: all system prompt text removed");
});

test("custom mode stripPatterns removes matching system lines while keeping the rest", () => {
  const cfg = deepMerge(defaultConfig(), {
    promptOptimizer: {
      mode: "custom",
      blockedSources: [],
      allowedSources: [],
      protectedPrefixes: ["core/"],
      stripPatterns: ["You are a PyTorch expert[^.\\n]*\\.?", "([invalid"],
    },
  });
  const system: SystemPartLike[] = [
    { text: "Follow the tool protocol carefully.\nYou are a PyTorch expert who specializes in CUDA kernels.\nBe concise." },
    { text: "You are a PyTorch expert only in the custom strip mode." },
  ];
  const res = optimizeSystemPrompt(system, "Fix TypeScript", cfg);
  assert.equal(res.system.length, 1);
  assert.match(res.system[0].text, /Follow the tool protocol carefully/);
  assert.match(res.system[0].text, /Be concise/);
  assert.doesNotMatch(res.system[0].text, /PyTorch/);
  assert.equal(res.findings.filter((f) => f.kind === "stripped_text" && f.removed).length, 2);
  assert.ok(res.removedTokens > 0);
});
