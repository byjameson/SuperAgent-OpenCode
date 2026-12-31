#!/usr/bin/env node
/**
 * Minimal OpenAI-compatible chat-completions mock server (streaming + non-streaming).
 * Used for free, deterministic, offline end-to-end tests of the OpenCode adapter.
 *
 * Env:
 *   MOCK_PORT    port to listen on (default 4199)
 *   MOCK_LOG     JSONL file to append every incoming request to
 *   MOCK_SCRIPT  JSON file: { "responses": [ { content?: string, tool_calls?: [...], usage?: {...}, status?: number, error?: string } ] }
 *                The n-th request (0-based) uses responses[n] or the last response when exhausted.
 *   MOCK_STATE   JSON file tracking the request counter (optional)
 */
import http from "node:http";
import fs from "node:fs";

const port = Number(process.env.MOCK_PORT || 4199);
const logFile = process.env.MOCK_LOG || "";
const scriptFile = process.env.MOCK_SCRIPT || "";
let counter = 0;

function loadScript() {
  if (!scriptFile || !fs.existsSync(scriptFile)) return { responses: [{ content: "OK from mock provider." }] };
  try {
    return JSON.parse(fs.readFileSync(scriptFile, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return { responses: [{ content: "OK from mock provider." }] };
  }
}

function pickResponse(script, n) {
  const responses = Array.isArray(script.responses) && script.responses.length ? script.responses : [{ content: "OK from mock provider." }];
  return responses[Math.min(n, responses.length - 1)];
}

function estimatePromptChars(body) {
  try {
    return JSON.stringify(body.messages ?? body.input ?? body).length;
  } catch {
    return 0;
  }
}

function sse(res, obj) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const raw = Buffer.concat(chunks).toString("utf8");
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = { _raw: raw };
    }
    const path = req.url || "";
    if (req.method === "GET" && path.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "mock-1", object: "model" }] }));
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "not found" } }));
      return;
    }
    const script = loadScript();
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    // Auxiliary requests (title generation etc.) have no tools; do not consume the main script.
    const isMain = hasTools || script.auxAsMain === true;
    const n = isMain ? counter++ : -1;
    const chosen = isMain ? pickResponse(script, n) : { content: script.auxContent ?? "Mock Title" };
    if (logFile) {
      const entry = {
        n,
        isMain,
        path,
        method: req.method,
        at: Date.now(),
        model: body.model,
        stream: body.stream === true,
        promptChars: estimatePromptChars(body),
        usage: chosen.status && chosen.status >= 400 ? null : {
          prompt_tokens: chosen.usage?.prompt_tokens ?? 100,
          completion_tokens: chosen.usage?.completion_tokens ?? 10,
          cached_tokens: chosen.usage?.cached_tokens ?? 0,
          defaulted: !chosen.usage,
        },
        toolNames: hasTools ? body.tools.map((t) => t?.function?.name ?? t?.name) : [],
        messages: body.messages,
        tools: body.tools,
        bodyKeys: Object.keys(body),
      };
      fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
    }
    if (chosen.status && chosen.status >= 400) {
      res.writeHead(chosen.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: chosen.error || "mock error", type: "mock_error" } }));
      return;
    }
    const content = typeof chosen.content === "string" ? chosen.content : "OK from mock provider.";
    const toolCalls = Array.isArray(chosen.tool_calls) ? chosen.tool_calls : [];
    const usage = {
      prompt_tokens: chosen.usage?.prompt_tokens ?? 100,
      completion_tokens: chosen.usage?.completion_tokens ?? 10,
      total_tokens: (chosen.usage?.prompt_tokens ?? 100) + (chosen.usage?.completion_tokens ?? 10),
      prompt_tokens_details: {
        cached_tokens: chosen.usage?.cached_tokens ?? 0,
      },
    };
    const id = `chatcmpl-mock-${n}`;
    const created = Math.floor(Date.now() / 1000);
    if (body.stream === false) {
      res.writeHead(200, { "content-type": "application/json" });
      const message = { role: "assistant", content: toolCalls.length ? null : content };
      if (toolCalls.length) {
        message.tool_calls = toolCalls.map((tc, i) => ({
          id: tc.id ?? `call_mock_${n}_${i}`,
          type: "function",
          function: { name: tc.name ?? tc.function?.name, arguments: typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? tc.function?.arguments ?? {}) },
        }));
      }
      res.end(JSON.stringify({ id, object: "chat.completion", created, model: body.model ?? "mock-1", choices: [{ index: 0, message, finish_reason: toolCalls.length ? "tool_calls" : "stop" }], usage }));
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    sse(res, { id, object: "chat.completion.chunk", created, model: body.model ?? "mock-1", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
    if (toolCalls.length) {
      toolCalls.forEach((tc, i) => {
        const args = typeof tc.arguments === "string" ? tc.arguments : JSON.stringify(tc.arguments ?? {});
        sse(res, {
          id,
          object: "chat.completion.chunk",
          created,
          model: body.model ?? "mock-1",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: i,
                    id: tc.id ?? `call_mock_${n}_${i}`,
                    type: "function",
                    function: { name: tc.name ?? tc.function?.name, arguments: args },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      });
      sse(res, { id, object: "chat.completion.chunk", created, model: body.model ?? "mock-1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    } else {
      // stream content in two chunks to exercise streaming
      const mid = Math.max(1, Math.floor(content.length / 2));
      sse(res, { id, object: "chat.completion.chunk", created, model: body.model ?? "mock-1", choices: [{ index: 0, delta: { content: content.slice(0, mid) }, finish_reason: null }] });
      if (content.length > mid) {
        sse(res, { id, object: "chat.completion.chunk", created, model: body.model ?? "mock-1", choices: [{ index: 0, delta: { content: content.slice(mid) }, finish_reason: null }] });
      }
      sse(res, { id, object: "chat.completion.chunk", created, model: body.model ?? "mock-1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    }
    if (chosen.includeUsage !== false) {
      sse(res, { id, object: "chat.completion.chunk", created, model: body.model ?? "mock-1", choices: [], usage });
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`mock provider listening on http://127.0.0.1:${port}`);
});
