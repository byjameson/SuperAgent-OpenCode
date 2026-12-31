/**
 * Local, deterministic coding benchmark tasks for real-api-ab.mjs.
 *
 * Every task is a tiny dependency-free Node.js project with:
 *   - visible tests the agent can run (`node test.mjs`),
 *   - hidden behavioral tests run outside the agent's turn loop,
 *   - a reference solution used only by `--self-test`.
 *
 * The tasks are intentionally small so the benchmark measures coding reliability and
 * token/cache behavior, not benchmark-specific domain knowledge. No network access is
 * needed inside a sandbox after the task starts.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

function verifyModule(projectDir, imports, body, { timeout = 60_000 } = {}) {
  const lines = [`import assert from "node:assert/strict";`];
  for (const [name, rel] of Object.entries(imports)) {
    lines.push(`const ${name} = await import(${JSON.stringify(pathToFileURL(join(projectDir, rel)).href)});`);
  }
  lines.push(body);
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", lines.join("\n")], {
    cwd: projectDir,
    encoding: "utf8",
    timeout,
    windowsHide: true,
  });
  const output = `${result.stdout || ""}\n${result.stderr || ""}`.trim();
  const detail = output
    ? output.slice(-1500)
    : result.error
      ? String(result.error.message || result.error)
      : `verifier exited with status ${result.status}`;
  return { ok: result.status === 0, detail };
}

function hiddenCheck(label, projectDir, imports, body) {
  const result = verifyModule(projectDir, imports, body);
  return [[label, result.ok, result.detail]];
}

// ---------------------------------------------------------------------------
// Task definitions
// ---------------------------------------------------------------------------

const csvTask = {
  id: "fix-csv-quotes",
  files: {
    "src/csv.mjs": `export function parseCsv(text) {
  if (text === "") return [];
  return text
    .replace(/\\r\\n/g, "\\n")
    .split("\\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split(","));
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { parseCsv } from "./src/csv.mjs";

assert.deepEqual(parseCsv("a,b\\n1,2\\n"), [["a", "b"], ["1", "2"]]);
assert.deepEqual(parseCsv('name,note\\nAda,"hello, world"\\n'), [["name", "note"], ["Ada", "hello, world"]]);
assert.deepEqual(parseCsv('x,y\\n"a ""quote""",2\\n'), [["x", "y"], ['a "quote"', "2"]]);
assert.deepEqual(parseCsv('a,b\\n"line1\\nline2",z\\n'), [["a", "b"], ["line1\\nline2", "z"]]);
console.log("csv tests passed");
`,
  },
  turns: [
    {
      prompt:
        "Fix `parseCsv` in `src/csv.mjs`. The current implementation naively splits on commas and newlines. Make it implement RFC-4180-style parsing for this task: commas and newlines inside double-quoted fields belong to the field; doubled quotes `\"\"` inside a quoted field become one literal quote; handle both LF and CRLF record endings; quoted empty fields and trailing empty fields must be preserved; do not emit a phantom empty row for a trailing newline; empty input returns `[]`. Keep the exported `parseCsv(text)` API. Run `node test.mjs` to verify your work.",
    },
  ],
  solution: {
    "src/csv.mjs": `export function parseCsv(text) {
  if (text === "") return [];
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\\r" || ch === "\\n") {
      if (ch === "\\r" && text[i + 1] === "\\n") i++;
      row.push(field);
      field = "";
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}
`,
  },
  checks: (texts, ctx) =>
    hiddenCheck(
      "csv parsing edge cases",
      ctx.projectDir,
      { csv: "src/csv.mjs" },
      `
assert.deepEqual(csv.parseCsv(""), []);
assert.deepEqual(csv.parseCsv("a,b\\n1,2\\n"), [["a", "b"], ["1", "2"]]);
assert.deepEqual(csv.parseCsv("a,b\\r\\n1,2\\r\\n"), [["a", "b"], ["1", "2"]]);
assert.deepEqual(csv.parseCsv("a,b\\n1,2"), [["a", "b"], ["1", "2"]]);
assert.deepEqual(csv.parseCsv('name,note\\nAda,"hello, world"\\n'), [["name", "note"], ["Ada", "hello, world"]]);
assert.deepEqual(csv.parseCsv('x,y\\n"a ""quote""",2\\n'), [["x", "y"], ['a "quote"', "2"]]);
assert.deepEqual(csv.parseCsv('a,b\\n"line1\\nline2",z\\n'), [["a", "b"], ["line1\\nline2", "z"]]);
assert.deepEqual(csv.parseCsv('a,b\\n"",2\\n'), [["a", "b"], ["", "2"]]);
assert.deepEqual(csv.parseCsv("a,b\\n1,\\n"), [["a", "b"], ["1", ""]]);
assert.deepEqual(csv.parseCsv("a,b\\n,\\n"), [["a", "b"], ["", ""]]);
`,
    ),
};

const lruTask = {
  id: "fix-lru-cache",
  files: {
    "src/lru.mjs": `export class LruCache {
  constructor(capacity) {
    this.capacity = capacity;
    this.map = new Map();
  }
  get size() {
    return this.map.size;
  }
  has(key) {
    return this.map.has(key);
  }
  get(key) {
    return this.map.get(key);
  }
  set(key, value) {
    this.map.set(key, value);
    if (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return this;
  }
  delete(key) {
    return this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { LruCache } from "./src/lru.mjs";

assert.throws(() => new LruCache(0), RangeError);
const cache = new LruCache(2);
cache.set("a", 1).set("b", 2);
assert.equal(cache.get("a"), 1);
cache.set("c", 3);
assert.equal(cache.has("a"), true);
assert.equal(cache.has("b"), false);
assert.equal(cache.has("c"), true);
console.log("lru tests passed");
`,
  },
  turns: [
    {
      prompt:
        "Fix the LRU cache in `src/lru.mjs`. Requirements: the constructor must throw `RangeError` unless `capacity` is a positive integer; `get(key)` returns the stored value and marks that key as most recently used (missing keys return `undefined` without changing the cache); `set(key, value)` inserts or updates a key and marks it most recently used, evicting the least recently used entry when the capacity is exceeded, then returns the cache; `has(key)` must not change recency; `delete` and `clear` keep their current Map-like behavior. Keep the exported `LruCache` class and its `size` getter. Run `node test.mjs` to verify.",
    },
  ],
  solution: {
    "src/lru.mjs": `export class LruCache {
  constructor(capacity) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError("capacity must be a positive integer");
    }
    this.capacity = capacity;
    this.map = new Map();
  }
  get size() {
    return this.map.size;
  }
  has(key) {
    return this.map.has(key);
  }
  get(key) {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }
  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, value);
    if (this.map.size > this.capacity) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    return this;
  }
  delete(key) {
    return this.map.delete(key);
  }
  clear() {
    this.map.clear();
  }
}
`,
  },
  checks: (texts, ctx) =>
    hiddenCheck(
      "LRU eviction and recency semantics",
      ctx.projectDir,
      { lru: "src/lru.mjs" },
      `
assert.throws(() => new lru.LruCache(0), RangeError);
assert.throws(() => new lru.LruCache(-1), RangeError);
assert.throws(() => new lru.LruCache(1.5), RangeError);
assert.throws(() => new lru.LruCache("2"), RangeError);
const cache = new lru.LruCache(2);
cache.set("a", 1).set("b", 2);
assert.equal(cache.get("a"), 1);
cache.set("c", 3);
assert.equal(cache.has("a"), true);
assert.equal(cache.has("b"), false);
assert.equal(cache.has("c"), true);
cache.set("a", 9);
cache.set("d", 4);
assert.equal(cache.has("c"), false, "updating a key must refresh its recency");
assert.equal(cache.get("a"), 9);
assert.equal(cache.has("d"), true);
assert.equal(cache.size, 2);
assert.equal(cache.get("missing"), undefined);
assert.equal(cache.has("missing"), false);
assert.equal(cache.delete("a"), true);
assert.equal(cache.delete("a"), false);
cache.clear();
assert.equal(cache.size, 0);
const one = new lru.LruCache(1);
one.set("x", 1).set("y", 2);
assert.equal(one.has("x"), false);
assert.equal(one.get("y"), 2);
`,
    ),
};

const routerTask = {
  id: "fix-router-precedence",
  files: {
    "src/router.mjs": `export class Router {
  constructor() {
    this.routes = [];
  }
  add(method, pattern, handler) {
    this.routes.push({
      method: method.toUpperCase(),
      parts: pattern.split("/").filter(Boolean),
      handler,
    });
    return this;
  }
  match(method, path) {
    const target = path.split("/").filter(Boolean);
    for (const route of this.routes) {
      if (route.method !== method.toUpperCase()) continue;
      if (route.parts.length !== target.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < route.parts.length; i++) {
        const part = route.parts[i];
        if (part.startsWith(":")) params[part.slice(1)] = target[i];
        else if (part !== target[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: route.handler, params };
    }
    return null;
  }
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { Router } from "./src/router.mjs";

const router = new Router();
const param = () => "param";
const me = () => "me";
const wild = () => "wild";
router.add("GET", "/users/:id", param);
router.add("GET", "/users/me", me);
assert.equal(router.match("GET", "/users/me").handler, me);
assert.deepEqual(router.match("GET", "/users/Ada%20Lovelace").params, { id: "Ada Lovelace" });
router.add("GET", "/files/*", wild);
assert.equal(router.match("GET", "/files/a/b.txt").handler, wild);
assert.equal(router.match("POST", "/users/me"), null);
console.log("router tests passed");
`,
  },
  turns: [
    {
      prompt:
        "Fix the router in `src/router.mjs`. Requirements: methods match case-insensitively; ignore query strings (`?…`) and fragments (`#…`) when matching; split on `/` and ignore leading/trailing empty segments. Patterns support static segments, `:name` segments that match exactly one non-empty segment and decode the captured value with `decodeURIComponent`, and a final `*` segment that matches one or more remaining segments and stores the raw remainder (segments joined with `/`) in `params[\"*\"]`. When multiple routes match, the most specific wins: at the first differing segment static > `:param` > `*`; ties keep insertion order. No match returns `null`; a match returns `{ handler, params }`. Keep the exported `Router` class and `add`/`match` methods. Run `node test.mjs`.",
    },
  ],
  solution: {
    "src/router.mjs": `function partRank(part) {
  if (part === "*") return 1;
  if (part.startsWith(":")) return 2;
  return 3;
}

export class Router {
  constructor() {
    this.routes = [];
  }
  add(method, pattern, handler) {
    const parts = String(pattern).split("/").filter(Boolean);
    this.routes.push({ method: String(method).toUpperCase(), parts, handler, order: this.routes.length });
    return this;
  }
  match(method, path) {
    const wantedMethod = String(method).toUpperCase();
    const pathname = String(path).split(/[?#]/, 1)[0];
    const segments = pathname.split("/").filter(Boolean);
    const matches = [];
    for (const route of this.routes) {
      if (route.method !== wantedMethod) continue;
      const params = {};
      let i = 0;
      let ok = true;
      for (; i < route.parts.length; i++) {
        const part = route.parts[i];
        if (part === "*") {
          if (i !== route.parts.length - 1 || i >= segments.length) {
            ok = false;
            break;
          }
          params["*"] = segments.slice(i).join("/");
          i = segments.length;
          break;
        }
        if (i >= segments.length) {
          ok = false;
          break;
        }
        if (part.startsWith(":")) {
          if (!segments[i]) {
            ok = false;
            break;
          }
          try {
            params[part.slice(1)] = decodeURIComponent(segments[i]);
          } catch {
            params[part.slice(1)] = segments[i];
          }
        } else if (part !== segments[i]) {
          ok = false;
          break;
        }
      }
      if (ok && i === segments.length) matches.push({ route, params });
    }
    if (matches.length === 0) return null;
    matches.sort((a, b) => {
      const pa = a.route.parts;
      const pb = b.route.parts;
      const len = Math.min(pa.length, pb.length);
      for (let i = 0; i < len; i++) {
        const diff = partRank(pb[i]) - partRank(pa[i]);
        if (diff !== 0) return diff;
      }
      return a.route.order - b.route.order;
    });
    const best = matches[0];
    return { handler: best.route.handler, params: best.params };
  }
}
`,
  },
  checks: (texts, ctx) =>
    hiddenCheck(
      "route specificity, params and wildcard",
      ctx.projectDir,
      { router: "src/router.mjs" },
      `
const r = new router.Router();
const hParam = () => "param";
const hMe = () => "me";
const hWild = () => "wild";
const hSpecific = () => "specific";
r.add("GET", "/users/:id", hParam);
r.add("get", "/users/me", hMe);
assert.equal(r.match("get", "/users/me").handler, hMe);
assert.equal(r.match("GET", "/users/me?tab=1#top").handler, hMe);
const user = r.match("GET", "/users/Ada%20Lovelace?tab=profile");
assert.equal(user.handler, hParam);
assert.deepEqual(user.params, { id: "Ada Lovelace" });
assert.equal(r.match("GET", "/users/42/").params.id, "42");
assert.equal(r.match("POST", "/users/me"), null);
r.add("GET", "/files/*", hWild);
assert.equal(r.match("GET", "/files/a/b.txt").handler, hWild);
assert.equal(r.match("GET", "/files/a/b.txt").params["*"], "a/b.txt");
assert.equal(r.match("GET", "/files/"), null);
r.add("GET", "/files/:dir/readme", hSpecific);
assert.equal(r.match("GET", "/files/docs/readme").handler, hSpecific);
assert.deepEqual(r.match("GET", "/files/docs/readme").params, { dir: "docs" });
const r2 = new router.Router();
const hFirst = () => "first";
const hSecond = () => "second";
r2.add("GET", "/a/:x", hFirst);
r2.add("GET", "/a/:y", hSecond);
assert.equal(r2.match("GET", "/a/1").handler, hFirst, "ties keep insertion order");
`,
    ),
};

const poolTask = {
  id: "fix-async-pool",
  files: {
    "src/pool.mjs": `export function createPool(limit) {
  let active = 0;
  const queue = [];
  return {
    get active() {
      return active;
    },
    get pending() {
      return queue.length;
    },
    run(fn) {
      active++;
      return Promise.resolve()
        .then(fn)
        .finally(() => {
          active--;
        });
    },
  };
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { createPool } from "./src/pool.mjs";

assert.throws(() => createPool(0), RangeError);
const pool = createPool(2);
let active = 0;
let peak = 0;
const releases = [];
const job = (id) =>
  new Promise((resolve, reject) => {
    active++;
    peak = Math.max(peak, active);
    releases.push({
      id,
      finish: (ok) => {
        active--;
        if (ok) resolve(id);
        else reject(new Error("boom-" + id));
      },
    });
  });
const p1 = pool.run(() => job(1));
const p2 = pool.run(() => job(2));
const p3 = pool.run(() => job(3));
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(peak, 2);
assert.equal(releases.length, 2);
releases[0].finish(false);
await assert.rejects(p1, /boom-1/);
await new Promise((resolve) => setTimeout(resolve, 20));
assert.equal(releases.length, 3);
releases[1].finish(true);
releases[2].finish(true);
assert.deepEqual(await Promise.all([p2, p3]), [2, 3]);
console.log("pool tests passed");
`,
  },
  turns: [
    {
      prompt:
        "Fix the async task pool in `src/pool.mjs`. Requirements: `createPool(limit)` throws `RangeError` unless `limit` is a positive integer; `pool.run(fn)` accepts a function returning a value or a promise and returns a promise for its result; at most `limit` tasks may be active at once, extra tasks queue in FIFO order and start as soon as an active task finishes (including when a task rejects); a rejected task rejects only its own returned promise and the pool keeps processing the queue; `active` and `pending` getters must report current active and queued counts. Keep the current API. Run `node test.mjs`.",
    },
  ],
  solution: {
    "src/pool.mjs": `export function createPool(limit) {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  let active = 0;
  const queue = [];
  const pump = () => {
    while (active < limit && queue.length > 0) {
      const job = queue.shift();
      active++;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          active--;
          pump();
        });
    }
  };
  return {
    get active() {
      return active;
    },
    get pending() {
      return queue.length;
    },
    run(fn) {
      return new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        pump();
      });
    },
  };
}
`,
  },
  checks: (texts, ctx) =>
    hiddenCheck(
      "concurrency limit, FIFO queue and rejection recovery",
      ctx.projectDir,
      { pool: "src/pool.mjs" },
      `
assert.throws(() => pool.createPool(0), RangeError);
assert.throws(() => pool.createPool(-2), RangeError);
assert.throws(() => pool.createPool(1.5), RangeError);
const p = pool.createPool(2);
let active = 0;
let peak = 0;
const jobs = new Map();
const makeJob = (id) =>
  new Promise((resolve, reject) => {
    active++;
    peak = Math.max(peak, active);
    jobs.set(id, {
      finish: (kind) => {
        active--;
        if (kind === "reject") reject(new Error("boom-" + id));
        else resolve(id);
      },
    });
  });
const p1 = p.run(() => makeJob(1));
const p2 = p.run(() => makeJob(2));
const p3 = p.run(() => makeJob(3));
const p4 = p.run(() => makeJob(4));
await new Promise((r) => setTimeout(r, 20));
assert.equal(p.active, 2);
assert.equal(p.pending, 2);
assert.deepEqual([...jobs.keys()], [1, 2]);
jobs.get(1).finish("reject");
await assert.rejects(p1, /boom-1/);
await new Promise((r) => setTimeout(r, 20));
assert.equal(p.active, 2);
assert.equal(p.pending, 1);
assert.deepEqual([...jobs.keys()], [1, 2, 3]);
jobs.get(2).finish("resolve");
jobs.get(3).finish("resolve");
await assert.rejects(p1, /boom-1/);
assert.equal(await p2, 2);
assert.equal(await p3, 3);
assert.deepEqual(await Promise.all([p2, p3]), [2, 3]);
await new Promise((r) => setTimeout(r, 20));
assert.deepEqual([...jobs.keys()], [1, 2, 3, 4]);
assert.equal(p.pending, 0);
jobs.get(4).finish("resolve");
assert.equal(await p4, 4);
await new Promise((r) => setTimeout(r, 20));
assert.equal(p.active, 0);
assert.equal(p.pending, 0);
assert.equal(peak, 2);
const pZero = pool.createPool(1);
assert.equal(await pZero.run(() => 42), 42);
assert.equal(await pZero.run(async () => 7), 7);
`,
    ),
};

const renameTask = {
  id: "rename-sku-to-productId",
  files: {
    "src/inventory.mjs": `export function createItem({ sku, qty = 0 } = {}) {
  if (typeof sku !== "string" || !sku.trim()) throw new TypeError("sku must be a non-empty string");
  if (!Number.isInteger(qty) || qty < 0) throw new RangeError("qty must be a non-negative integer");
  return { sku, qty };
}

export function restock(item, amount) {
  if (!item || typeof item.sku !== "string") throw new TypeError("item.sku must be a string");
  if (!Number.isInteger(amount) || amount < 0) throw new RangeError("amount must be a non-negative integer");
  return { sku: item.sku, qty: item.qty + amount };
}
`,
    "src/orders.mjs": `export function orderTotal(lines, catalog) {
  if (!Array.isArray(lines)) throw new TypeError("lines must be an array");
  let total = 0;
  for (const line of lines) {
    const price = catalog?.[line.sku];
    if (typeof price !== "number" || !Number.isFinite(price)) throw new Error("unknown sku: " + line.sku);
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) throw new RangeError("quantity must be a positive integer");
    total += price * line.quantity;
  }
  return total;
}
`,
    "src/report.mjs": `export function formatReport(items) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  return items.map((item) => item.sku + ": " + item.qty).join("\\n");
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { createItem, restock } from "./src/inventory.mjs";
import { orderTotal } from "./src/orders.mjs";
import { formatReport } from "./src/report.mjs";

const item = createItem({ sku: "A-1", qty: 3 });
assert.deepEqual(item, { sku: "A-1", qty: 3 });
assert.deepEqual(restock(item, 2), { sku: "A-1", qty: 5 });
assert.equal(orderTotal([{ sku: "A-1", quantity: 2 }], { "A-1": 10 }), 20);
assert.equal(formatReport([item]), "A-1: 3");
console.log("inventory tests passed");
`,
  },
  turns: [
    {
      prompt:
        "Rename the item identifier field from `sku` to `productId` across this project. Update `src/inventory.mjs` (`createItem` input/output, validation and error messages, and `restock`), `src/orders.mjs` (line objects, catalog keys, error messages), `src/report.mjs` (formatted output uses the new field), and update `test.mjs` to use the new name. Keep all existing validation and pricing behavior unchanged, and do not leave a `sku` alias on returned items. Run `node test.mjs`.",
    },
  ],
  solution: {
    "src/inventory.mjs": `export function createItem({ productId, qty = 0 } = {}) {
  if (typeof productId !== "string" || !productId.trim()) throw new TypeError("productId must be a non-empty string");
  if (!Number.isInteger(qty) || qty < 0) throw new RangeError("qty must be a non-negative integer");
  return { productId, qty };
}

export function restock(item, amount) {
  if (!item || typeof item.productId !== "string") throw new TypeError("item.productId must be a string");
  if (!Number.isInteger(amount) || amount < 0) throw new RangeError("amount must be a non-negative integer");
  return { productId: item.productId, qty: item.qty + amount };
}
`,
    "src/orders.mjs": `export function orderTotal(lines, catalog) {
  if (!Array.isArray(lines)) throw new TypeError("lines must be an array");
  let total = 0;
  for (const line of lines) {
    const price = catalog?.[line.productId];
    if (typeof price !== "number" || !Number.isFinite(price)) throw new Error("unknown productId: " + line.productId);
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) throw new RangeError("quantity must be a positive integer");
    total += price * line.quantity;
  }
  return total;
}
`,
    "src/report.mjs": `export function formatReport(items) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  return items.map((item) => item.productId + ": " + item.qty).join("\\n");
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { createItem, restock } from "./src/inventory.mjs";
import { orderTotal } from "./src/orders.mjs";
import { formatReport } from "./src/report.mjs";

const item = createItem({ productId: "A-1", qty: 3 });
assert.deepEqual(item, { productId: "A-1", qty: 3 });
assert.deepEqual(restock(item, 2), { productId: "A-1", qty: 5 });
assert.equal(orderTotal([{ productId: "A-1", quantity: 2 }], { "A-1": 10 }), 20);
assert.equal(formatReport([item]), "A-1: 3");
console.log("inventory tests passed");
`,
  },
  checks: (texts, ctx) =>
    hiddenCheck(
      "productId rename across modules",
      ctx.projectDir,
      { inventory: "src/inventory.mjs", orders: "src/orders.mjs", report: "src/report.mjs" },
      `
const item = inventory.createItem({ productId: "A-1", qty: 3 });
assert.deepEqual(item, { productId: "A-1", qty: 3 });
assert.equal(Object.hasOwn(item, "sku"), false);
assert.deepEqual(inventory.restock(item, 2), { productId: "A-1", qty: 5 });
assert.equal(item.qty, 3);
assert.equal(
  orders.orderTotal(
    [{ productId: "A-1", quantity: 2 }, { productId: "B-2", quantity: 1 }],
    { "A-1": 10, "B-2": 4 },
  ),
  24,
);
assert.throws(() => orders.orderTotal([{ productId: "missing", quantity: 1 }], {}), /unknown productId/i);
assert.throws(() => inventory.createItem({ productId: "" }), TypeError);
assert.equal(
  report.formatReport([item, inventory.createItem({ productId: "B-2", qty: 1 })]),
  "A-1: 3\\nB-2: 1",
);
`,
    ),
};

const scheduleTask = {
  id: "fix-schedule-merge",
  files: {
    "src/schedule.mjs": `export function mergeRanges(ranges) {
  const out = [];
  for (const [start, end] of ranges) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      out.push([start, end]);
    }
  }
  return out;
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { mergeRanges } from "./src/schedule.mjs";

assert.deepEqual(mergeRanges([]), []);
assert.deepEqual(mergeRanges([[5, 7], [1, 3], [3, 5]]), [[1, 7]]);
assert.deepEqual(mergeRanges([[8, 10], [1, 9], [2, 3]]), [[1, 10]]);
assert.throws(() => mergeRanges("nope"), TypeError);
assert.throws(() => mergeRanges([[4, 3]]), RangeError);
assert.throws(() => mergeRanges([[1, Infinity]]), RangeError);
console.log("schedule tests passed");
`,
  },
  turns: [
    {
      prompt:
        "Fix `mergeRanges` in `src/schedule.mjs`. It receives an array of `[start, end]` numeric intervals and must return a sorted array of merged intervals without mutating the input. Requirements: throw `TypeError` if `ranges` is not an array; throw `RangeError` if any item is not a two-element array or has non-finite/non-number bounds or `start > end`; sort by start; merge overlapping and touching intervals (next start <= current end, including zero-length intervals); return fresh arrays; empty input returns `[]`. Keep the exported `mergeRanges` function. Run `node test.mjs`.",
    },
  ],
  solution: {
    "src/schedule.mjs": `export function mergeRanges(ranges) {
  if (!Array.isArray(ranges)) throw new TypeError("ranges must be an array");
  const normalized = ranges.map((range) => {
    if (!Array.isArray(range) || range.length !== 2) {
      throw new RangeError("each range must be [start, end]");
    }
    const [start, end] = range;
    if (
      typeof start !== "number" ||
      typeof end !== "number" ||
      !Number.isFinite(start) ||
      !Number.isFinite(end) ||
      start > end
    ) {
      throw new RangeError("range bounds must be finite numbers with start <= end");
    }
    return [start, end];
  });
  normalized.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out = [];
  for (const [start, end] of normalized) {
    const last = out[out.length - 1];
    if (last && start <= last[1]) {
      last[1] = Math.max(last[1], end);
    } else {
      out.push([start, end]);
    }
  }
  return out;
}
`,
  },
  checks: (texts, ctx) =>
    hiddenCheck(
      "range sorting, adjacency merge and validation",
      ctx.projectDir,
      { schedule: "src/schedule.mjs" },
      `
assert.deepEqual(schedule.mergeRanges([]), []);
assert.throws(() => schedule.mergeRanges("x"), TypeError);
assert.throws(() => schedule.mergeRanges([[1]]), RangeError);
assert.throws(() => schedule.mergeRanges([[1, 2], [4, 3]]), RangeError);
assert.throws(() => schedule.mergeRanges([[1, Infinity]]), RangeError);
assert.throws(() => schedule.mergeRanges([[1, "2"]]), RangeError);
const input = [[5, 7], [1, 3], [3, 5], [10, 11], [11, 11], [20, 20]];
const before = JSON.stringify(input);
const merged = schedule.mergeRanges(input);
assert.deepEqual(merged, [[1, 7], [10, 11], [20, 20]]);
assert.equal(JSON.stringify(input), before, "input must not be mutated");
assert.deepEqual(schedule.mergeRanges([[8, 10], [1, 9], [2, 3]]), [[1, 10]]);
assert.deepEqual(schedule.mergeRanges([[5, 6], [1, 2]]), [[1, 2], [5, 6]]);
assert.deepEqual(schedule.mergeRanges([[1, 2], [2, 3], [4, 5]]), [[1, 3], [4, 5]]);
`,
    ),
};

const todoCliTask = {
  id: "add-cli-json",
  files: {
    "bin/todo.mjs": `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const file = resolve(process.env.TODO_FILE || "todos.json");

function load() {
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8"));
}

function save(todos) {
  writeFileSync(file, JSON.stringify(todos, null, 2));
}

const [command, ...rest] = process.argv.slice(2);
const todos = load();

if (command === "list") {
  if (todos.length === 0) {
    console.log("No todos.");
  } else {
    todos.forEach((todo, index) => console.log(String(index + 1) + ". " + todo));
  }
} else if (command === "add") {
  const text = rest.join(" ").trim();
  if (!text) {
    console.error("Missing todo text.");
    process.exit(1);
  }
  todos.push(text);
  save(todos);
  console.log("Added: " + text);
} else {
  console.error("Usage: todo.mjs <add|list> [text]");
  process.exit(1);
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "todo-cli-test-"));
const env = { ...process.env, TODO_FILE: join(dir, "todos.json") };
function run(args) {
  return spawnSync(process.execPath, ["bin/todo.mjs", ...args], { env, encoding: "utf8" });
}
try {
  let r = run(["list"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /No todos/);
  r = run(["add", "Buy", "milk"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Added: Buy milk/);
  r = run(["list"]);
  assert.match(r.stdout, /1\\. Buy milk/);
  r = run(["list", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), ["Buy milk"]);
  r = run(["add", "Walk dog", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { added: "Walk dog", count: 2 });
  r = run(["add"]);
  assert.notEqual(r.status, 0);
  console.log("todo cli tests passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`,
  },
  turns: [
    {
      prompt:
        "Add a `--json` output flag to the todo CLI in `bin/todo.mjs`. `list --json` must print a JSON array of stored todo strings (including `[]` when empty) and exit 0; `add <text> --json` must store the todo and print `{\"added\": text, \"count\": totalCount}` with `count` equal to the total number of todos after adding. The `--json` flag may appear before or after the todo text for `add` (remove it from the argument list before joining the text). Without `--json`, keep the existing human-readable output, storage via `TODO_FILE`/`todos.json`, and missing-text error behavior. Run `node test.mjs`.",
    },
  ],
  solution: {
    "bin/todo.mjs": `#!/usr/bin/env node
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const file = resolve(process.env.TODO_FILE || "todos.json");

function load() {
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8"));
}

function save(todos) {
  writeFileSync(file, JSON.stringify(todos, null, 2));
}

const rawArgs = process.argv.slice(2);
const json = rawArgs.includes("--json");
const args = rawArgs.filter((arg) => arg !== "--json");
const [command, ...rest] = args;
const todos = load();

if (command === "list") {
  if (json) {
    console.log(JSON.stringify(todos));
  } else if (todos.length === 0) {
    console.log("No todos.");
  } else {
    todos.forEach((todo, index) => console.log(String(index + 1) + ". " + todo));
  }
} else if (command === "add") {
  const text = rest.join(" ").trim();
  if (!text) {
    console.error("Missing todo text.");
    process.exit(1);
  }
  todos.push(text);
  save(todos);
  if (json) {
    console.log(JSON.stringify({ added: text, count: todos.length }));
  } else {
    console.log("Added: " + text);
  }
} else {
  console.error("Usage: todo.mjs <add|list> [text]");
  process.exit(1);
}
`,
  },
  checks: (texts, ctx) =>
    hiddenCheck(
      "todo CLI JSON mode and human output",
      ctx.projectDir,
      {},
      `
const { spawnSync } = await import("node:child_process");
const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const dir = mkdtempSync(join(tmpdir(), "todo-verify-"));
const file = join(dir, "todos.json");
const env = { ...process.env, TODO_FILE: file };
const run = (args) =>
  spawnSync(process.execPath, ["bin/todo.mjs", ...args], { cwd: ${JSON.stringify(ctx.projectDir)}, env, encoding: "utf8" });
try {
  let r = run(["list", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), []);
  r = run(["add", "First task", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { added: "First task", count: 1 });
  r = run(["add", "--json", "Second task"]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { added: "Second task", count: 2 });
  r = run(["list", "--json"]);
  assert.deepEqual(JSON.parse(r.stdout), ["First task", "Second task"]);
  r = run(["list"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim().split(/\\r?\\n/).join("|"), "1. First task|2. Second task");
  r = run(["add", "Third task"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Added: Third task/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), ["First task", "Second task", "Third task"]);
  r = run(["list", "--json"]);
  assert.equal(JSON.parse(r.stdout).length, 3);
  r = run(["add", "--json"]);
  assert.notEqual(r.status, 0);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
`,
    ),
};

const tokenizerTask = {
  id: "fix-tokenizer",
  files: {
    "src/tokenizer.mjs": `export function tokenize(expr) {
  return [...expr]
    .filter((ch) => !/\\s/.test(ch))
    .map((ch) => {
      if (/[0-9]/.test(ch)) return { type: "number", value: ch };
      if (/[a-zA-Z_]/.test(ch)) return { type: "ident", value: ch };
      if (ch === "(") return { type: "lparen", value: ch };
      if (ch === ")") return { type: "rparen", value: ch };
      if ("+-*/<>=!&|".includes(ch)) return { type: "op", value: ch };
      throw new Error("Unexpected character: " + ch);
    });
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { tokenize } from "./src/tokenizer.mjs";

assert.deepEqual(tokenize("1+2"), [
  { type: "number", value: "1" },
  { type: "op", value: "+" },
  { type: "number", value: "2" },
]);
assert.deepEqual(tokenize("foo12 >= 3.14"), [
  { type: "ident", value: "foo12" },
  { type: "op", value: ">=" },
  { type: "number", value: "3.14" },
]);
assert.deepEqual(tokenize("a && b != 0"), [
  { type: "ident", value: "a" },
  { type: "op", value: "&&" },
  { type: "ident", value: "b" },
  { type: "op", value: "!=" },
  { type: "number", value: "0" },
]);
console.log("tokenizer tests passed");
`,
  },
  turns: [
    {
      prompt:
        "Fix `tokenize` in `src/tokenizer.mjs`. Requirements: skip whitespace; return tokens shaped `{ type, value }` with types `number`, `ident`, `op`, `lparen`, `rparen`; numbers are one or more digits optionally followed by a dot and at least one digit (e.g. `12`, `3.14`); identifiers are `[A-Za-z_][A-Za-z0-9_]*`; parentheses have types `lparen`/`rparen`; operators are the two-character sequences `<=`, `>=`, `==`, `!=`, `&&`, `||` and the single characters `+ - * / % < > = !` (only the listed pairs are combined; e.g. `=>` is two tokens); unknown characters throw `Error` containing `Unexpected character`; empty input returns `[]`. Keep the exported `tokenize(expr)` function. Run `node test.mjs`.",
    },
  ],
  solution: {
    "src/tokenizer.mjs": `const TWO_CHAR_OPS = new Set(["<=", ">=", "==", "!=", "&&", "||"]);
const SINGLE_CHAR_OPS = new Set(["+", "-", "*", "/", "%", "<", ">", "=", "!"]);

export function tokenize(expr) {
  if (typeof expr !== "string") throw new TypeError("expr must be a string");
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\\s/.test(ch)) {
      i++;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const m = /^\\d+(?:\\.\\d+)?/.exec(expr.slice(i));
      tokens.push({ type: "number", value: m[0] });
      i += m[0].length;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expr.slice(i));
      tokens.push({ type: "ident", value: m[0] });
      i += m[0].length;
      continue;
    }
    if (ch === "(") {
      tokens.push({ type: "lparen", value: ch });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen", value: ch });
      i++;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if (SINGLE_CHAR_OPS.has(ch)) {
      tokens.push({ type: "op", value: ch });
      i++;
      continue;
    }
    throw new Error("Unexpected character: " + ch);
  }
  return tokens;
}
`,
  },
  checks: (texts, ctx) =>
    hiddenCheck(
      "tokenizer numbers, identifiers and operators",
      ctx.projectDir,
      { tokenizer: "src/tokenizer.mjs" },
      `
assert.deepEqual(tokenizer.tokenize(""), []);
assert.deepEqual(tokenizer.tokenize("1+2"), [
  { type: "number", value: "1" },
  { type: "op", value: "+" },
  { type: "number", value: "2" },
]);
assert.deepEqual(tokenizer.tokenize("  foo12 >= 3.14 && _x != 0 "), [
  { type: "ident", value: "foo12" },
  { type: "op", value: ">=" },
  { type: "number", value: "3.14" },
  { type: "op", value: "&&" },
  { type: "ident", value: "_x" },
  { type: "op", value: "!=" },
  { type: "number", value: "0" },
]);
assert.deepEqual(tokenizer.tokenize("a<=b||c==10"), [
  { type: "ident", value: "a" },
  { type: "op", value: "<=" },
  { type: "ident", value: "b" },
  { type: "op", value: "||" },
  { type: "ident", value: "c" },
  { type: "op", value: "==" },
  { type: "number", value: "10" },
]);
assert.deepEqual(tokenizer.tokenize("(x+1)*2.5 % 2"), [
  { type: "lparen", value: "(" },
  { type: "ident", value: "x" },
  { type: "op", value: "+" },
  { type: "number", value: "1" },
  { type: "rparen", value: ")" },
  { type: "op", value: "*" },
  { type: "number", value: "2.5" },
  { type: "op", value: "%" },
  { type: "number", value: "2" },
]);
assert.deepEqual(tokenizer.tokenize("a=>b"), [
  { type: "ident", value: "a" },
  { type: "op", value: "=" },
  { type: "op", value: ">" },
  { type: "ident", value: "b" },
]);
assert.throws(() => tokenizer.tokenize("a $ b"), /Unexpected character/);
assert.throws(() => tokenizer.tokenize("1."), /Unexpected character/);
`,
    ),
};

const pricingTask = {
  id: "two-turn-pricing",
  files: {
    "src/pricing.mjs": `export function applyDiscount(cents, percent) {
  return cents - Math.floor((cents * percent) / 100);
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { applyDiscount } from "./src/pricing.mjs";

assert.equal(applyDiscount(199, 15), 169);
assert.equal(applyDiscount(101, 50), 51);
assert.equal(applyDiscount(100, 0), 100);
assert.equal(applyDiscount(100, 100), 0);
assert.throws(() => applyDiscount(-1, 10), RangeError);
assert.throws(() => applyDiscount(100, 101), RangeError);
console.log("pricing tests passed");
`,
  },
  turns: [
    {
      prompt:
        "Fix `applyDiscount(cents, percent)` in `src/pricing.mjs`. `cents` must be a non-negative integer and `percent` must be a finite number between 0 and 100 inclusive; throw `RangeError` otherwise. Return the discounted price in integer cents, rounded to the nearest cent with exact halves rounded up (for example `applyDiscount(199, 15)` is `169` and `applyDiscount(101, 50)` is `51`). Keep the exported function and run `node test.mjs`.",
    },
    {
      prompt:
        "Now extend the same `src/pricing.mjs` module with `summarizeOrders(orders)`. `orders` must be an array (throw `TypeError` otherwise); each order is `{ items: [...] }` where `items` is an array. Each item is `{ priceCents, quantity, discountPercent? }`: `priceCents` is a non-negative integer, `quantity` is a positive integer, and `discountPercent` defaults to 0 and must be valid for `applyDiscount` (throw `RangeError` for invalid item numbers). For each item, apply its discount to `priceCents` using the same rounding rules as the fixed `applyDiscount`, multiply by `quantity`, and sum everything. Return `{ orderCount, itemCount, totalCents }`; empty input returns `{ orderCount: 0, itemCount: 0, totalCents: 0 }`. Update `test.mjs` to cover the new function and run it.",
    },
  ],
  solution: {
    "src/pricing.mjs": `export function applyDiscount(cents, percent) {
  if (!Number.isInteger(cents) || cents < 0) {
    throw new RangeError("cents must be a non-negative integer");
  }
  if (typeof percent !== "number" || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new RangeError("percent must be between 0 and 100");
  }
  return Math.round((cents * (100 - percent)) / 100);
}

export function summarizeOrders(orders) {
  if (!Array.isArray(orders)) throw new TypeError("orders must be an array");
  let orderCount = 0;
  let itemCount = 0;
  let totalCents = 0;
  for (const order of orders) {
    if (!order || !Array.isArray(order.items)) throw new TypeError("each order must have an items array");
    orderCount++;
    for (const item of order.items) {
      if (
        !item ||
        !Number.isInteger(item.priceCents) ||
        item.priceCents < 0 ||
        !Number.isInteger(item.quantity) ||
        item.quantity < 1
      ) {
        throw new RangeError("invalid item priceCents or quantity");
      }
      const discount = item.discountPercent ?? 0;
      const unit = applyDiscount(item.priceCents, discount);
      totalCents += unit * item.quantity;
      itemCount++;
    }
  }
  return { orderCount, itemCount, totalCents };
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { applyDiscount, summarizeOrders } from "./src/pricing.mjs";

assert.equal(applyDiscount(199, 15), 169);
assert.equal(applyDiscount(101, 50), 51);
assert.equal(applyDiscount(100, 0), 100);
assert.equal(applyDiscount(100, 100), 0);
assert.throws(() => applyDiscount(-1, 10), RangeError);
assert.throws(() => applyDiscount(100, 101), RangeError);
assert.deepEqual(summarizeOrders([]), { orderCount: 0, itemCount: 0, totalCents: 0 });
assert.deepEqual(
  summarizeOrders([{ items: [{ priceCents: 199, quantity: 2, discountPercent: 15 }, { priceCents: 100, quantity: 1 }] }]),
  { orderCount: 1, itemCount: 2, totalCents: 438 },
);
console.log("pricing tests passed");
`,
  },
  checks: (texts, ctx) => {
    const discount = verifyModule(
      ctx.projectDir,
      { pricing: "src/pricing.mjs" },
      `
assert.equal(pricing.applyDiscount(199, 15), 169);
assert.equal(pricing.applyDiscount(101, 50), 51);
assert.equal(pricing.applyDiscount(1, 50), 1);
assert.equal(pricing.applyDiscount(0, 100), 0);
assert.equal(pricing.applyDiscount(12345, 0), 12345);
assert.throws(() => pricing.applyDiscount(-1, 10), RangeError);
assert.throws(() => pricing.applyDiscount(1.5, 10), RangeError);
assert.throws(() => pricing.applyDiscount(100, -1), RangeError);
assert.throws(() => pricing.applyDiscount(100, 100.1), RangeError);
assert.throws(() => pricing.applyDiscount(100, NaN), RangeError);
`,
    );
    const summary = verifyModule(
      ctx.projectDir,
      { pricing: "src/pricing.mjs" },
      `
if (typeof pricing.summarizeOrders !== "function") throw new Error("summarizeOrders is missing");
assert.deepEqual(pricing.summarizeOrders([]), { orderCount: 0, itemCount: 0, totalCents: 0 });
const result = pricing.summarizeOrders([
  { items: [{ priceCents: 199, quantity: 2, discountPercent: 15 }, { priceCents: 100, quantity: 1 }] },
  { items: [{ priceCents: 101, quantity: 1, discountPercent: 50 }] },
]);
assert.deepEqual(result, { orderCount: 2, itemCount: 3, totalCents: 489 });
assert.throws(() => pricing.summarizeOrders("nope"), TypeError);
assert.throws(() => pricing.summarizeOrders([{ items: [{ priceCents: 100, quantity: 0 }] }]), RangeError);
assert.throws(() => pricing.summarizeOrders([{ items: [{ priceCents: 100, quantity: 1, discountPercent: 101 }] }]), RangeError);
`,
    );
    return [
      ["applyDiscount rounding and validation", discount.ok, discount.detail],
      ["summarizeOrders integration", summary.ok, summary.detail],
    ];
  },
};

const queryTask = {
  id: "two-turn-query",
  files: {
    "src/query.mjs": `export function paginate(items, page, pageSize) {
  const start = page * pageSize;
  return items.slice(start, start + pageSize);
}

export function sortBy(items, key, direction = "asc") {
  return [...items].sort((a, b) => {
    if (a[key] < b[key]) return direction === "asc" ? -1 : 1;
    if (a[key] > b[key]) return direction === "asc" ? 1 : -1;
    return 0;
  });
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { paginate, sortBy } from "./src/query.mjs";

const items = [
  { id: 1, score: 30 },
  { id: 2, score: 10 },
  { id: 3, score: 20 },
];
assert.deepEqual(paginate([1, 2, 3, 4, 5], 1, 2), [1, 2]);
assert.deepEqual(paginate([1, 2, 3, 4, 5], 2, 2), [3, 4]);
assert.deepEqual(paginate([1, 2, 3, 4, 5], 3, 2), [5]);
assert.deepEqual(sortBy(items, "score", "asc").map((x) => x.id), [2, 3, 1]);
assert.deepEqual(sortBy(items, "score", "desc").map((x) => x.id), [1, 3, 2]);
assert.throws(() => sortBy(items, "score", "up"), RangeError);
console.log("query tests passed");
`,
  },
  turns: [
    {
      prompt:
        "Fix `paginate` and `sortBy` in `src/query.mjs`. `paginate(items, page, pageSize)` must throw `TypeError` if `items` is not an array and `RangeError` unless `page` and `pageSize` are positive integers; `page` is 1-based; return a new array slice (do not mutate `items`) and return `[]` when the page is past the end. `sortBy(items, key, direction = \"asc\")` must throw `TypeError` if `items` is not an array and `RangeError` unless `direction` is `\"asc\"` or `\"desc\"`; return a new sorted array, ordering by the top-level `key` property using JavaScript `<`/`>` comparisons, preserving the original order for ties, and not mutating `items`. Keep both exported functions and run `node test.mjs`.",
    },
    {
      prompt:
        "Now add `search(items, options = {})` to `src/query.mjs`. It returns a new array. Validate that `items` is an array and that `options.query`, `options.tag`, `options.sort` (when provided) are strings (`TypeError` otherwise). Filtering: `query` keeps items whose `title` contains the query case-insensitively (an empty/omitted query matches all), and `tag` keeps items whose `tags` array includes that exact tag; combine both filters with AND. If `sort` is provided, sort the filtered results using the fixed `sortBy` with `direction` defaulting to `\"asc\"`. If `pageSize` is provided, paginate the result with the fixed `paginate` using `page` defaulting to 1; otherwise return all results. Invalid `page`/`pageSize` values should throw via `paginate`. Update `test.mjs` to cover `search` and run it.",
    },
  ],
  solution: {
    "src/query.mjs": `export function paginate(items, page, pageSize) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  if (!Number.isInteger(page) || page < 1) throw new RangeError("page must be a positive integer");
  if (!Number.isInteger(pageSize) || pageSize < 1) throw new RangeError("pageSize must be a positive integer");
  const start = (page - 1) * pageSize;
  return items.slice(start, start + pageSize);
}

export function sortBy(items, key, direction = "asc") {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  if (direction !== "asc" && direction !== "desc") {
    throw new RangeError('direction must be "asc" or "desc"');
  }
  return [...items].sort((a, b) => {
    if (a[key] < b[key]) return direction === "asc" ? -1 : 1;
    if (a[key] > b[key]) return direction === "asc" ? 1 : -1;
    return 0;
  });
}

export function search(items, options = {}) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  if (!options || typeof options !== "object") throw new TypeError("options must be an object");
  const { query, tag, sort, direction, page, pageSize } = options;
  if (query !== undefined && typeof query !== "string") throw new TypeError("query must be a string");
  if (tag !== undefined && typeof tag !== "string") throw new TypeError("tag must be a string");
  if (sort !== undefined && typeof sort !== "string") throw new TypeError("sort must be a string");
  const needle = (query ?? "").toLowerCase();
  let result = items.filter((item) => {
    const title = typeof item?.title === "string" ? item.title : "";
    if (needle && !title.toLowerCase().includes(needle)) return false;
    if (tag !== undefined && (!Array.isArray(item?.tags) || !item.tags.includes(tag))) return false;
    return true;
  });
  if (sort !== undefined) result = sortBy(result, sort, direction ?? "asc");
  if (pageSize !== undefined) result = paginate(result, page ?? 1, pageSize);
  return result;
}
`,
    "test.mjs": `import assert from "node:assert/strict";
import { paginate, sortBy, search } from "./src/query.mjs";

const items = [
  { id: 1, title: "Alpha report", tags: ["work", "urgent"], score: 30 },
  { id: 2, title: "Beta alpha", tags: ["work"], score: 10 },
  { id: 3, title: "Gamma", tags: ["personal"], score: 20 },
  { id: 4, title: "Alpha notes", tags: ["work", "urgent"], score: 40 },
];
assert.deepEqual(paginate([1, 2, 3, 4, 5], 1, 2), [1, 2]);
assert.deepEqual(paginate([1, 2, 3, 4, 5], 2, 2), [3, 4]);
assert.deepEqual(paginate([1, 2, 3, 4, 5], 3, 2), [5]);
assert.deepEqual(paginate([1, 2, 3, 4, 5], 4, 2), []);
assert.throws(() => paginate([1], 0, 2), RangeError);
assert.deepEqual(sortBy(items, "score", "desc").map((x) => x.id), [4, 1, 3, 2]);
assert.throws(() => sortBy(items, "score", "up"), RangeError);
assert.deepEqual(search(items, { query: "alpha" }).map((x) => x.id), [1, 2, 4]);
assert.deepEqual(search(items, { query: "alpha", tag: "urgent" }).map((x) => x.id), [1, 4]);
assert.deepEqual(search(items, { tag: "work", sort: "score", direction: "desc" }).map((x) => x.id), [4, 1, 2]);
assert.deepEqual(search(items, { query: "alpha", sort: "score", direction: "asc", page: 2, pageSize: 2 }).map((x) => x.id), [4]);
console.log("query tests passed");
`,
  },
  checks: (texts, ctx) => {
    const base = verifyModule(
      ctx.projectDir,
      { query: "src/query.mjs" },
      `
const input = [1, 2, 3, 4, 5];
assert.deepEqual(query.paginate(input, 1, 2), [1, 2]);
assert.deepEqual(query.paginate(input, 2, 2), [3, 4]);
assert.deepEqual(query.paginate(input, 3, 2), [5]);
assert.deepEqual(query.paginate(input, 4, 2), []);
assert.deepEqual(input, [1, 2, 3, 4, 5]);
assert.throws(() => query.paginate("x", 1, 2), TypeError);
assert.throws(() => query.paginate(input, 0, 2), RangeError);
assert.throws(() => query.paginate(input, 1, 0), RangeError);
assert.throws(() => query.paginate(input, 1.5, 2), RangeError);
const items = [
  { id: 1, score: 30 },
  { id: 2, score: 10 },
  { id: 3, score: 20 },
  { id: 4, score: 10 },
];
const asc = query.sortBy(items, "score", "asc");
assert.deepEqual(asc.map((x) => x.id), [2, 4, 3, 1]);
assert.deepEqual(query.sortBy(items, "score", "desc").map((x) => x.id), [1, 3, 2, 4]);
assert.deepEqual(items.map((x) => x.id), [1, 2, 3, 4]);
assert.throws(() => query.sortBy(items, "score", "up"), RangeError);
assert.throws(() => query.sortBy("x", "score"), TypeError);
`,
    );
    const integrated = verifyModule(
      ctx.projectDir,
      { query: "src/query.mjs" },
      `
if (typeof query.search !== "function") throw new Error("search is missing");
const items = [
  { id: 1, title: "Alpha report", tags: ["work", "urgent"], score: 30 },
  { id: 2, title: "Beta alpha", tags: ["work"], score: 10 },
  { id: 3, title: "Gamma", tags: ["personal"], score: 20 },
  { id: 4, title: "Alpha notes", tags: ["work", "urgent"], score: 40 },
];
assert.deepEqual(query.search(items, {}).map((x) => x.id), [1, 2, 3, 4]);
assert.deepEqual(query.search(items, { query: "" }).map((x) => x.id), [1, 2, 3, 4]);
assert.deepEqual(query.search(items, { query: "alpha" }).map((x) => x.id), [1, 2, 4]);
assert.deepEqual(query.search(items, { query: "ALPHA", tag: "urgent" }).map((x) => x.id), [1, 4]);
assert.deepEqual(query.search(items, { tag: "work", sort: "score", direction: "desc" }).map((x) => x.id), [4, 1, 2]);
assert.deepEqual(
  query.search(items, { query: "alpha", sort: "score", direction: "asc", page: 2, pageSize: 2 }).map((x) => x.id),
  [4],
);
assert.deepEqual(query.search(items, { page: 1, pageSize: 3 }).map((x) => x.id), [1, 2, 3]);
assert.deepEqual(query.search(items, { query: "zzz" }), []);
assert.equal(query.search(items, {}).length, 4);
assert.throws(() => query.search("x"), TypeError);
assert.throws(() => query.search(items, { query: 5 }), TypeError);
assert.throws(() => query.search(items, { pageSize: 0 }), RangeError);
`,
    );
    return [
      ["paginate and sortBy behavior", base.ok, base.detail],
      ["search filtering, sorting and pagination", integrated.ok, integrated.detail],
    ];
  },
};

export function buildLocalCodingTasks() {
  // Keep every arm on the same short leash: the agent should implement the fix, run the
  // visible tests, and stop instead of spending minutes on extra self-verification.
  const finishClause =
    " Work autonomously with minimal edits. Once `node test.mjs` passes, stop immediately with a one-sentence summary; do not add extra verification or refactors.";
  return [csvTask, lruTask, routerTask, poolTask, renameTask, scheduleTask, todoCliTask, tokenizerTask, pricingTask, queryTask].map(
    (task) => ({
      ...task,
      turns: task.turns.map((turn) => ({ ...turn, prompt: turn.prompt + finishClause })),
    }),
  );
}

// ---------------------------------------------------------------------------
// Reference-solution self-test (`node benchmark/local-coding-tasks.mjs --self-test`)
// ---------------------------------------------------------------------------
function writeTaskFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, ...rel.split("/"));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

function runSelfTest() {
  const tasks = buildLocalCodingTasks();
  let failed = 0;
  for (const task of tasks) {
    const root = mkdtempSync(join(tmpdir(), `am-coding-${task.id}-`));
    const dir = join(root, "proj");
    mkdirSync(dir, { recursive: true });
    try {
      writeTaskFiles(dir, task.files);
      const initial = task.checks([], { arm: "selftest-initial", projectDir: dir }).map(([name, ok, detail]) => ({ name, ok: !!ok, detail }));
      const initialFailed = initial.some((c) => !c.ok);
      if (!initialFailed) {
        failed++;
        console.error(`FAIL ${task.id}: initial buggy files unexpectedly pass all hidden checks`);
        for (const c of initial) console.error(`  - ${c.name}: ${c.ok ? "ok" : "FAIL"}`);
        continue;
      }
      writeTaskFiles(dir, task.solution || {});
      const finalChecks = task.checks([], { arm: "selftest-solution", projectDir: dir }).map(([name, ok, detail]) => ({ name, ok: !!ok, detail }));
      const allOk = finalChecks.every((c) => c.ok);
      if (!allOk) {
        failed++;
        console.error(`FAIL ${task.id}: reference solution does not pass all hidden checks`);
        for (const c of finalChecks) console.error(`  - ${c.name}: ${c.ok ? "ok" : `FAIL\n${c.detail}`}`);
      } else {
        console.log(`ok   ${task.id} (${finalChecks.length} hidden check${finalChecks.length === 1 ? "" : "s"}; initial fails as expected)`);
      }
      // Also make sure the visible test script runs in the reference state.
      const visible = spawnSync(process.execPath, ["test.mjs"], { cwd: dir, encoding: "utf8", timeout: 60_000, windowsHide: true });
      if (visible.status !== 0) {
        failed++;
        console.error(`FAIL ${task.id}: reference visible test failed\n${(visible.stdout + visible.stderr).trim().slice(-1000)}`);
      }
    } catch (err) {
      failed++;
      console.error(`FAIL ${task.id}: ${String(err?.stack || err)}`);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
  console.log(`\n${tasks.length - failed}/${tasks.length} local coding tasks passed self-test`);
  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runSelfTest();
}
