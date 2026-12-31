#!/usr/bin/env node
/**
 * Transparent OpenAI-compatible recording proxy for the real-API A/B benchmark.
 *
 * OpenCode points its provider `baseURL` at this local proxy. The proxy forwards
 * requests to the real upstream API, streams responses back unchanged, and logs
 * request shape + provider-reported usage without ever logging credentials.
 *
 * Env:
 *   PROXY_PORT                 local port (default 4299)
 *   PROXY_UPSTREAM             upstream base URL incl. /v1 (e.g. https://host/v1)
 *   PROXY_LOG                  JSONL log file
 *   PROXY_MAX_PROMPT_TOKENS    hard cumulative prompt-token cap (0 = unlimited)
 *   PROXY_MAX_REQUESTS         hard request count cap (0 = unlimited)
 *   PROXY_MAX_COMPLETION_TOKENS hard cumulative completion-token cap (0 = unlimited)
 *   PROXY_MAX_PROMPT_CHARS     optional per-request message-character cap (0 = unlimited;
 *                              used to simulate a limited-context provider window)
 *   PROXY_ADMIN_TOKEN          required token for /stats, /log and /shutdown when set
 */
import http from "node:http";
import https from "node:https";
import fs from "node:fs";

const port = Number(process.env.PROXY_PORT || 4299);
const upstream = (process.env.PROXY_UPSTREAM || "").replace(/\/+$/, "");
const logFile = process.env.PROXY_LOG || "";
const adminToken = process.env.PROXY_ADMIN_TOKEN || "";
const maxPrompt = Number(process.env.PROXY_MAX_PROMPT_TOKENS || 0);
const maxCompletion = Number(process.env.PROXY_MAX_COMPLETION_TOKENS || 0);
const maxRequests = Number(process.env.PROXY_MAX_REQUESTS || 0);
const maxPromptChars = Number(process.env.PROXY_MAX_PROMPT_CHARS || 0);

if (!upstream) {
  console.error("PROXY_UPSTREAM is required");
  process.exit(1);
}

const totals = { requests: 0, mainRequests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, rejected: 0 };
const logEntries = [];
let mainCounter = 0;

function logEntry(entry) {
  logEntries.push(entry);
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, JSON.stringify(entry) + "\n");
  } catch {
    // logging must never break proxying
  }
}

function extractUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const prompt = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0) || 0;
  const completion = Number(usage.completion_tokens ?? usage.output_tokens ?? 0) || 0;
  const details = usage.prompt_tokens_details || usage.input_tokens_details || {};
  const cached = Number(details.cached_tokens ?? details.cached_read_tokens ?? usage.cached_tokens ?? 0) || 0;
  const completionDetails = usage.completion_tokens_details || usage.output_tokens_details || {};
  const reasoning = Number(completionDetails.reasoning_tokens ?? 0) || 0;
  return { prompt, completion, cached, reasoning, raw: usage };
}

function parseResponseUsage(contentType, rawText) {
  let usage = null;
  let model = null;
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("text/event-stream") || /(^|\n)data:\s*\{/.test(rawText)) {
    const lines = rawText.split(/\r?\n/);
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("data:")) continue;
      const payload = t.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const obj = JSON.parse(payload);
        if (obj.usage) usage = extractUsage(obj.usage) || usage;
        if (obj.model) model = obj.model;
        if (obj.error) return { usage, model, error: obj.error };
      } catch {
        // partial or non-JSON SSE line
      }
    }
  } else if (rawText) {
    try {
      const obj = JSON.parse(rawText);
      if (obj.usage) usage = extractUsage(obj.usage);
      if (obj.model) model = obj.model;
      if (obj.error) return { usage, model, error: obj.error };
    } catch {
      // non-JSON body
    }
  }
  return { usage, model };
}

function usageFromHeaders(headers) {
  // Some gateways expose token counts only in headers (e.g. x-usage-*). Best effort.
  const h = headers || {};
  const pick = (k) => Number(h[k] ?? 0) || 0;
  const prompt = pick("x-usage-prompt-tokens") || pick("x-prompt-tokens");
  const completion = pick("x-usage-completion-tokens") || pick("x-completion-tokens");
  if (!prompt && !completion) return null;
  return { prompt, completion, cached: pick("x-usage-cached-tokens"), reasoning: 0, raw: { fromHeaders: true } };
}

const server = http.createServer((req, res) => {
  const url = req.url || "/";
  if (req.method === "GET" && (url === "/health" || url.endsWith("/health"))) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  const isAdminPath = req.method === "GET" && (url === "/stats" || url === "/log" || url === "/shutdown");
  if (isAdminPath && adminToken && req.headers["x-proxy-admin"] !== adminToken) {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "forbidden" }));
    return;
  }
  if (req.method === "GET" && url === "/stats") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(totals));
    return;
  }
  if (req.method === "GET" && url === "/log") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(logEntries));
    return;
  }
  if (req.method === "GET" && url === "/shutdown") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    setTimeout(() => process.exit(0), 50);
    return;
  }

  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const rawReq = Buffer.concat(chunks);
    let body = {};
    try {
      body = rawReq.length ? JSON.parse(rawReq.toString("utf8")) : {};
    } catch {
      body = {};
    }
    const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
    const isMain = hasTools;
    const n = isMain ? mainCounter++ : -1;
    const t0 = Date.now();
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const baseEntry = {
      n,
      isMain,
      at: t0,
      method: req.method,
      path: url,
      model: body.model ?? null,
      stream: body.stream === true,
      promptChars: JSON.stringify(body.messages ?? body.input ?? body).length,
      messageCount: messages.length,
      toolNames: hasTools ? body.tools.map((t) => t?.function?.name ?? t?.name) : [],
      lastUserChars: (() => {
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i]?.role === "user") return JSON.stringify(messages[i]).length;
        }
        return 0;
      })(),
      bodyKeys: Object.keys(body),
      messages,
    };

    // Optional simulated provider context limit: reject requests whose message payload
    // exceeds the configured character budget (ethical benchmark simulation, not a real
    // provider limit; used to compare limited-context behaviour).
    if (maxPromptChars > 0 && baseEntry.promptChars > maxPromptChars) {
      totals.rejected++;
      logEntry({
        ...baseEntry,
        status: 400,
        error: `context_length_exceeded: simulated provider limit (${baseEntry.promptChars} > ${maxPromptChars} message chars)`,
        promptCharsLimit: maxPromptChars,
        elapsedMs: Date.now() - t0,
        totals: { ...totals },
      });
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: `context_length_exceeded: request has ${baseEntry.promptChars} message chars, simulated provider limit is ${maxPromptChars}`,
            type: "context_length_exceeded",
          },
        }),
      );
      return;
    }

    // Hard budget gate (checked before forwarding; counters update from provider usage after a response).
    const overBudget =
      (maxRequests > 0 && totals.requests >= maxRequests) ||
      (maxPrompt > 0 && totals.promptTokens >= maxPrompt) ||
      (maxCompletion > 0 && totals.completionTokens >= maxCompletion);
    if (overBudget) {
      totals.rejected++;
      logEntry({ ...baseEntry, status: 429, budgetRejected: true, elapsedMs: Date.now() - t0, totals: { ...totals } });
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "benchmark budget cap reached", type: "budget_cap" } }));
      return;
    }

    let target;
    try {
      target = new URL(upstream + url);
      // Keep the upstream base path; incoming url already starts with /v1/... matching upstream ending in /v1.
      if (upstream.endsWith("/v1") && url.startsWith("/v1")) {
        target = new URL(upstream.slice(0, -3) + url);
      }
    } catch (e) {
      logEntry({ ...baseEntry, status: 500, error: "bad upstream url" });
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad upstream url" } }));
      return;
    }
    const lib = target.protocol === "https:" ? https : http;
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (["host", "connection", "content-length", "accept-encoding", "transfer-encoding"].includes(lk)) continue;
      if (v === undefined) continue;
      // never log headers/credentials; forward as-is
      headers[k] = v;
    }
    headers["accept-encoding"] = "identity";
    headers["content-length"] = String(rawReq.length);

    const upReq = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        method: req.method,
        path: target.pathname + target.search,
        headers,
      },
      (upRes) => {
        const status = upRes.statusCode || 502;
        const outHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          const lk = k.toLowerCase();
          if (["content-length", "transfer-encoding", "connection", "content-encoding"].includes(lk)) continue;
          if (v !== undefined) outHeaders[k] = v;
        }
        res.writeHead(status, outHeaders);
        const respChunks = [];
        upRes.on("data", (c) => {
          respChunks.push(c);
          res.write(c);
        });
        upRes.on("end", () => {
          res.end();
          const rawText = Buffer.concat(respChunks).toString("utf8");
          const parsed = parseResponseUsage(upRes.headers["content-type"], rawText);
          const usage = parsed.usage || usageFromHeaders(upRes.headers);
          const prompt = usage?.prompt ?? 0;
          const completion = usage?.completion ?? 0;
          const cached = usage?.cached ?? 0;
          const reasoning = usage?.reasoning ?? 0;
          totals.requests++;
          if (isMain) totals.mainRequests++;
          totals.promptTokens += prompt;
          totals.completionTokens += completion;
          totals.cachedTokens += cached;
          logEntry({
            ...baseEntry,
            status,
            elapsedMs: Date.now() - t0,
            responseModel: parsed.model,
            prompt_tokens: prompt,
            completion_tokens: completion,
            cached_tokens: cached,
            reasoning_tokens: reasoning,
            usageRaw: usage?.raw ?? null,
            usageMissing: !usage,
            responseChars: rawText.length,
            responsePreview: status >= 400 ? rawText.slice(0, 500).replace(/Bearer\s+\S+/gi, "Bearer ***") : undefined,
            error: parsed.error ? JSON.stringify(parsed.error).slice(0, 500) : undefined,
            totals: { ...totals },
          });
        });
        upRes.on("error", (err) => {
          logEntry({ ...baseEntry, status, error: String(err?.message || err) });
          res.destroy();
        });
      },
    );
    upReq.on("error", (err) => {
      logEntry({ ...baseEntry, status: 502, error: String(err?.message || err), elapsedMs: Date.now() - t0 });
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `upstream error: ${err?.message || err}`, type: "proxy_error" } }));
    });
    upReq.end(rawReq);
  });
});

server.listen(port, "127.0.0.1", () => {
  console.log(`recording proxy listening on http://127.0.0.1:${port} -> ${upstream}`);
});
