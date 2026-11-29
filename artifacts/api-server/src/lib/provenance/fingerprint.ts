import { createHash } from "node:crypto";

export const FINGERPRINT_VERSION = "fingerprint-1";
export const SHINGLE_SIZE = 5;
export const JACCARD_THRESHOLD = 0.9;
export const MAX_SIMHASH_DISTANCE = 3;

/**
 * Canonical form used for content hashing, fingerprints, and copy clustering.
 * Whitespace and case changes are not new content; punctuation and wording are.
 */
export function normalizeDocumentText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Collapses whitespace only; used for exact quote comparison. */
export function normalizeWhitespace(text: string): string {
  return text.normalize("NFKC").replace(/\s+/g, " ").trim();
}

export function contentHash(text: string): string {
  return createHash("sha256").update(normalizeDocumentText(text)).digest("hex");
}

export function tokenize(text: string): string[] {
  return normalizeDocumentText(text).match(/[a-z0-9]+/g) ?? [];
}

export function shingles(text: string, size = SHINGLE_SIZE): Set<string> {
  const tokens = tokenize(text);
  const output = new Set<string>();
  if (tokens.length === 0) return output;
  if (tokens.length <= size) {
    output.add(tokens.join(" "));
    return output;
  }
  for (let index = 0; index + size <= tokens.length; index += 1) {
    output.add(tokens.slice(index, index + size).join(" "));
  }
  return output;
}

export function jaccardSimilarity(left: string, right: string, size = SHINGLE_SIZE): number {
  const a = shingles(left, size);
  const b = shingles(right, size);
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const value of a) {
    if (b.has(value)) intersection += 1;
  }
  return intersection / (a.size + b.size - intersection);
}

function hashToken(token: string): bigint {
  const digest = createHash("sha256").update(token).digest();
  return digest.readBigUInt64BE(0);
}

/**
 * 64-bit simhash over token frequencies. The hex string is stable across
 * processes and compare via Hamming distance, so near-duplicate detection does
 * not require storing the full document text.
 */
export function simhash64(text: string): string {
  const counts = new Map<string, number>();
  for (const token of tokenize(text)) counts.set(token, (counts.get(token) ?? 0) + 1);
  const bits = new Array<number>(64).fill(0);
  for (const [token, weight] of counts) {
    const hash = hashToken(token);
    for (let bit = 0; bit < 64; bit += 1) {
      const set = (hash >> BigInt(bit)) & 1n;
      bits[bit] += set === 1n ? weight : -weight;
    }
  }
  let value = 0n;
  for (let bit = 0; bit < 64; bit += 1) {
    if (bits[bit] > 0) value |= 1n << BigInt(bit);
  }
  return value.toString(16).padStart(16, "0");
}

export function hammingDistance(left: string, right: string): number {
  if (!/^[0-9a-f]{16}$/i.test(left) || !/^[0-9a-f]{16}$/i.test(right)) {
    throw new Error("Simhash values must be 16-character hexadecimal strings.");
  }
  let value = BigInt(`0x${left}`) ^ BigInt(`0x${right}`);
  let distance = 0;
  while (value > 0n) {
    distance += Number(value & 1n);
    value >>= 1n;
  }
  return distance;
}

export function isNearDuplicate(
  left: { fingerprint: string | null; text?: string },
  right: { fingerprint: string | null; text?: string },
): boolean {
  if (left.fingerprint && right.fingerprint) {
    return hammingDistance(left.fingerprint, right.fingerprint) <= MAX_SIMHASH_DISTANCE;
  }
  if (left.text && right.text) {
    return jaccardSimilarity(left.text, right.text) >= JACCARD_THRESHOLD;
  }
  return false;
}

/**
 * Deterministic cluster id for a new content hash. Existing near-duplicates
 * reuse the cluster id of the earlier document instead of deriving a new one.
 */
export function copyClusterIdForHash(hash: string): string {
  return `cc_${createHash("sha256").update(`copy:${FINGERPRINT_VERSION}:${hash}`).digest("hex").slice(0, 24)}`;
}
