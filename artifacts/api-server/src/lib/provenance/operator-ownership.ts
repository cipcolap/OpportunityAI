import { normalizeHostname, normalizePublisherName } from "./independence.ts";
import type { PublisherTrustDecision } from "./publisher-trust.ts";

/**
 * A page can declare a publisher that its host's operator record does not name —
 * a departmental breadcrumb on a university site, for instance. Publisher trust
 * answers that with an alias record, which is a statement about the *name*.
 * Ownership is a different question: does this page belong to the organizer, or
 * does it merely mention it? The shipped answer needs the page to bind an
 * organization URL back to its own host, and a page that does not do that stays
 * private however trusted its publisher is.
 *
 * This module is the operator's answer to that second question for one exact
 * page. It is deliberately the narrowest record in the provenance chain: one
 * host, one canonical URL, one declared publisher string, one organizer, and a
 * written account of who approved it and why. It satisfies the ownership
 * prerequisite and nothing else — publication date, cycle, relevance, per-fact
 * support, terms, reuse policy and privacy are all still decided elsewhere, by
 * the same code that decides them for every other page.
 */
export const OPERATOR_OWNERSHIP_ENV = "APPROVED_PAGE_OWNERSHIP_CONFIRMATIONS";

export const OPERATOR_OWNERSHIP_POLICY_VERSION = "operator-ownership-v1";

/** The approval type the operator records; also the positive rule id. */
export const OPERATOR_OWNERSHIP_RULE_ID = "operator_approved_publisher_alias";

export type OperatorOwnershipRefusalId =
  | "operator_ownership_not_configured"
  | "operator_ownership_host_mismatch"
  | "operator_ownership_url_mismatch"
  | "operator_ownership_publisher_mismatch"
  | "operator_ownership_publisher_untrusted"
  | "operator_ownership_organizer_mismatch";

export type OperatorOwnershipRuleId = typeof OPERATOR_OWNERSHIP_RULE_ID | OperatorOwnershipRefusalId;

export type OperatorOwnershipEntry = {
  /** Exact host, normalized the way a publisher host record is. */
  host: string;
  /** The one page this confirmation answers for, in `exactPageUrl` form. */
  canonicalUrl: string;
  /** The complete publisher string the page must declare, as the operator wrote it. */
  declaredPublisher: string;
  /** The organizer this page belongs to; it must equal the host record's own organizer. */
  canonicalOrganizer: string;
  /** What the operator approved, in their own words. Never used for matching. */
  scope: string;
  /** Why the operator believes this page belongs to that organizer. Never used for matching. */
  rationale: string;
  /** When the confirmation was applied, as an ISO instant. */
  appliedAt: string;
  /** Where the permission came from — the brief, ticket or conversation that granted it. */
  approvalSource: string;
  policyVersion: string;
  /** Structured adapters can own a page without exposing it to the HTML crawler. */
  discoverable?: boolean;
};

export type OperatorOwnershipDecision = {
  confirmed: boolean;
  ruleId: OperatorOwnershipRuleId;
  reason: string;
  policyVersion: string;
  host: string | null;
  canonicalUrl: string | null;
  /** What the page itself declared, kept separate from what the operator confirmed. */
  declaredPublisher: string | null;
  /** The record consulted, or null when none reached this host and page. */
  entry: OperatorOwnershipEntry | null;
};

/**
 * One page, written as an absolute http(s) URL: hash dropped, trailing slash
 * dropped, query parameters sorted, everything else kept literally.
 *
 * Unlike `canonicalizeSourceUrl` this keeps tracking parameters, because an
 * operator approved a URL and a different query string is a different record to
 * match. It also does not fold `www.` away the way host normalization does: a
 * page served from `www.case.edu` is not the page the operator named, so a
 * redirect there is refused rather than quietly accepted.
 */
export function exactPageUrl(value: string | null | undefined): string | null {
  if (!value?.trim()) return null;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!url.hostname || url.username || url.password) return null;
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const params = [...url.searchParams.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const search = params.length ? `?${new URLSearchParams(params).toString()}` : "";
  return `${url.protocol}//${url.host}${path}${search}`;
}

function validHost(host: string | null): host is string {
  if (!host) return false;
  if (/[/\\:@*_[\]]/.test(host)) return false;
  if (!host.includes(".")) return false;
  return !/^\d+$/.test(host.split(".").pop() ?? "");
}

function text(record: Record<string, unknown>, key: string, max: number): string {
  const value = record[key];
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/**
 * A JSON array of confirmations. Every matching field and every audit field is
 * required: a record missing its scope, rationale, applied date or approval
 * source is dropped rather than trusted, because an approval nobody can account
 * for is not an approval. A wildcard anywhere in a matching field, a URL that is
 * only an origin, a URL whose host is not the record's own host, and a malformed
 * list all yield no record, so a broken configuration can only ever confirm less.
 */
export function parseOperatorOwnershipEntries(value: string | null | undefined): OperatorOwnershipEntry[] {
  if (!value?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries: OperatorOwnershipEntry[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const host = typeof record.host === "string" ? normalizeHostname(record.host) : null;
    if (!validHost(host)) continue;
    const rawUrl = text(record, "canonicalUrl", 2000);
    if (rawUrl.includes("*")) continue;
    const canonicalUrl = exactPageUrl(rawUrl);
    if (!canonicalUrl) continue;
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(canonicalUrl);
    } catch {
      continue;
    }
    // An origin is a host, not a page: a confirmation must name one document.
    if (parsedUrl.pathname.replace(/\/+$/, "") === "") continue;
    if (parsedUrl.hostname !== host) continue;
    const declaredPublisher = text(record, "declaredPublisher", 300);
    const canonicalOrganizer = text(record, "canonicalOrganizer", 300);
    if (!normalizePublisherName(declaredPublisher) || !normalizePublisherName(canonicalOrganizer)) continue;
    if (declaredPublisher.includes("*") || canonicalOrganizer.includes("*")) continue;
    const scope = text(record, "scope", 300);
    const rationale = text(record, "rationale", 500);
    const approvalSource = text(record, "approvalSource", 300);
    const appliedAtRaw = text(record, "appliedAt", 64);
    if (!scope || !rationale || !approvalSource || !appliedAtRaw) continue;
    const appliedAt = new Date(appliedAtRaw);
    if (Number.isNaN(appliedAt.getTime())) continue;
    const dedupeKey = `${host}|${canonicalUrl}|${normalizePublisherName(declaredPublisher)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const policyVersion = text(record, "policyVersion", 64) || OPERATOR_OWNERSHIP_POLICY_VERSION;
    entries.push({
      host,
      canonicalUrl,
      declaredPublisher,
      canonicalOrganizer,
      scope,
      rationale,
      appliedAt: appliedAt.toISOString(),
      approvalSource,
      policyVersion,
      ...(record.discoverable === false ? { discoverable: false } : {}),
    });
  }
  return entries;
}

export function readOperatorOwnershipEntries(env: NodeJS.ProcessEnv = process.env): OperatorOwnershipEntry[] {
  return parseOperatorOwnershipEntries(env[OPERATOR_OWNERSHIP_ENV]);
}

const REFUSAL_REASONS: Record<OperatorOwnershipRefusalId, string> = {
  operator_ownership_not_configured: "No operator has confirmed ownership of any page, so ownership rests on the page's own signals.",
  operator_ownership_host_mismatch: "No ownership confirmation names this exact host.",
  operator_ownership_url_mismatch: "An ownership confirmation names this host, but not this exact page.",
  operator_ownership_publisher_mismatch: "An ownership confirmation names this page, but not the publisher the page declares.",
  operator_ownership_publisher_untrusted: "An ownership confirmation names this page, but publisher trust is not established for it.",
  operator_ownership_organizer_mismatch: "The confirmation names an organizer the approved host record does not carry.",
};

/**
 * Exact host, exact canonical URL and exact declared publisher must all match the
 * same record at the same time. There is no suffix, prefix, substring or pattern
 * matching anywhere here: a host record is one hostname, a page record is one
 * URL, and a publisher record is one whole normalized string.
 *
 * Publisher trust is consulted last and is never bypassed. A confirmation cannot
 * make an unapproved host trusted, cannot resolve a publisher the alias list does
 * not carry, and cannot name an organizer the host record does not already name.
 */
export function evaluateOperatorOwnership(input: {
  host: string | null | undefined;
  canonicalUrl: string | null | undefined;
  declaredPublisher?: string | null;
  trust: PublisherTrustDecision | null;
  entries: readonly OperatorOwnershipEntry[];
}): OperatorOwnershipDecision {
  const host = input.host ? normalizeHostname(input.host) : null;
  const canonicalUrl = exactPageUrl(input.canonicalUrl);
  const declaredPublisher = input.declaredPublisher?.trim() || null;
  const base = {
    confirmed: false,
    policyVersion: OPERATOR_OWNERSHIP_POLICY_VERSION,
    host,
    canonicalUrl,
    declaredPublisher,
    entry: null as OperatorOwnershipEntry | null,
  };
  const refuse = (ruleId: OperatorOwnershipRefusalId, entry: OperatorOwnershipEntry | null = null) => ({
    ...base, ruleId, reason: REFUSAL_REASONS[ruleId], entry,
  });

  if (!input.entries.length) return refuse("operator_ownership_not_configured");
  if (!host || !canonicalUrl) return refuse("operator_ownership_host_mismatch");
  const forHost = input.entries.filter((entry) => entry.host === host);
  if (!forHost.length) return refuse("operator_ownership_host_mismatch");
  const entry = forHost.find((candidate) => candidate.canonicalUrl === canonicalUrl) ?? null;
  if (!entry) return refuse("operator_ownership_url_mismatch");
  if (normalizePublisherName(entry.declaredPublisher) !== normalizePublisherName(declaredPublisher)) {
    return refuse("operator_ownership_publisher_mismatch", entry);
  }
  if (!input.trust?.entry) return refuse("operator_ownership_publisher_untrusted", entry);
  if (normalizePublisherName(entry.canonicalOrganizer) !== input.trust.entry.organizerKey) {
    return refuse("operator_ownership_organizer_mismatch", entry);
  }
  if (!input.trust.trusted) return refuse("operator_ownership_publisher_untrusted", entry);

  return {
    ...base,
    confirmed: true,
    ruleId: OPERATOR_OWNERSHIP_RULE_ID,
    reason: "An operator confirmed that this exact page, declaring this exact publisher, belongs to the organizer "
      + "the approved host record names. Ownership only: every other publication precondition still applies.",
    entry,
  };
}

export function resolveOperatorOwnership(input: {
  host: string | null | undefined;
  canonicalUrl: string | null | undefined;
  declaredPublisher?: string | null;
  trust: PublisherTrustDecision | null;
  env?: NodeJS.ProcessEnv;
}): OperatorOwnershipDecision {
  const env = input.env ?? process.env;
  return evaluateOperatorOwnership({
    host: input.host,
    canonicalUrl: input.canonicalUrl,
    declaredPublisher: input.declaredPublisher ?? null,
    trust: input.trust,
    entries: readOperatorOwnershipEntries(env),
  });
}

/**
 * The audit payload for one decision: what was decided, under which rule and
 * policy version, when, and — when a record was consulted — the operator's own
 * scope, rationale, applied date and approval source. It rides the existing
 * `role_assigned` and `visibility_changed` events' JSONB details, so the basis of
 * the decision is recoverable from the audit trail without a new event type.
 */
export function operatorOwnershipAudit(
  decision: OperatorOwnershipDecision,
  decidedAt: Date,
): Record<string, unknown> {
  return {
    ruleId: decision.ruleId,
    policyVersion: decision.policyVersion,
    confirmed: decision.confirmed,
    reason: decision.reason,
    decidedAt: decidedAt.toISOString(),
    host: decision.host,
    canonicalUrl: decision.canonicalUrl,
    declaredPublisher: decision.declaredPublisher,
    record: decision.entry
      ? {
        canonicalOrganizer: decision.entry.canonicalOrganizer,
        declaredPublisher: decision.entry.declaredPublisher,
        scope: decision.entry.scope,
        rationale: decision.entry.rationale,
        appliedAt: decision.entry.appliedAt,
        approvalSource: decision.entry.approvalSource,
        policyVersion: decision.entry.policyVersion,
      }
      : null,
  };
}