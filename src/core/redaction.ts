/**
 * Deterministic, dependency-free secret redaction for opt-in retention mode.
 * Disabled by default so the archive stays lossless unless the user opts in.
 */
const PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:sk|rk)-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
  [/\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi, "Bearer [REDACTED]"],
  [/(-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----)[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----)/g, "$1[REDACTED]$2"],
  [/((?:api[_-]?key|access[_-]?token|secret|password)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"',;]{4,})/gi, "$1[REDACTED]"],
];

export function redactSecrets(text: string, extraPatterns: string[] = []): string {
  let out = text;
  for (const [pattern, replacement] of PATTERNS) out = out.replace(pattern, replacement);
  for (const raw of extraPatterns) {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > 500) continue;
    try {
      out = out.replace(new RegExp(raw, "g"), "[REDACTED]");
    } catch {
      // Ignore invalid user-supplied patterns; keep the built-in redaction active.
    }
  }
  return out;
}

export function createRedactor(enabled: boolean, extraPatterns: string[] = []): ((text: string) => string) | undefined {
  if (!enabled) return undefined;
  return (text: string) => redactSecrets(text, extraPatterns);
}
