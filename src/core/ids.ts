import { createHash, randomBytes } from "node:crypto";

export function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${randomBytes(6).toString("hex")}`;
}

export function sha256(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Normalization used only for deterministic duplicate detection; originals are always stored verbatim. */
export function normalizeForHash(content: string): string {
  return content.replace(/\r\n/g, "\n").trim().replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").toLowerCase();
}

export function contentHash(content: string): string {
  return sha256(normalizeForHash(content));
}

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}
