import { normalizeHostname, normalizePublisherName } from "./independence.ts";

export const PUBLISHER_TRUST_POLICY_VERSION = "publisher-trust-v1";

/** Operator-configured list of publisher hosts whose identity has been verified by a human. */
export const PUBLISHER_TRUST_ENV = "APPROVED_PUBLISHER_DOMAINS";

/**
 * Operator-configured list of exact publisher bindings for an already approved
 * host, as a JSON array. A host record answers for one organizer name; this is
 * the separate, narrower record for one named unit on that same host.
 */
export const PUBLISHER_ALIAS_ENV = "APPROVED_PUBLISHER_ALIASES";

export const PUBLISHER_ALIAS_POLICY_VERSION = "publisher-alias-v1";

export type PublisherTrustState = "verified" | "ambiguous" | "unknown";

export type PublisherTrustRuleId =
  | "approved_publisher_domain"
  | "approved_publisher_alias"
  | "approved_publisher_organizer_mismatch"
  | "approved_publisher_organizer_undeclared"
  | "no_approved_publisher_record"
  | "publisher_host_unreadable"
  | "allowlist_not_configured";

export type PublisherTrustEntry = {
  /** Exact, normalized host. Subdomains are separate records, never implied. */
  host: string;
  /** The organizer this host was verified for, or null when approved for any declared publisher. */
  organizerKey: string | null;
};

export type PublisherAliasEntry = {
  /** Exact host, normalized the same way a host record is. */
  host: string;
  /** The complete publisher string the page must declare, as the operator wrote it. */
  declaredPublisher: string;
  /** The organizer this binding resolves to; it must equal the host record's own organizer. */
  canonicalOrganizer: string;
  /** What the operator approved in their own words. Never used for matching. */
  scope: string;
  policyVersion: string;
};

export type PublisherTrustDecision = {
  trusted: boolean;
  state: PublisherTrustState;
  ruleId: PublisherTrustRuleId;
  reason: string;
  host: string | null;
  entry: PublisherTrustEntry | null;
  /** The alias record that carried the decision, or null when a host record alone decided it. */
  alias: PublisherAliasEntry | null;
};

const UNTRUSTED = (
  host: string | null,
  ruleId: PublisherTrustRuleId,
  reason: string,
  state: PublisherTrustState,
): PublisherTrustDecision => ({ trusted: false, state, ruleId, reason, host, entry: null, alias: null });

/**
 * `domain=organizer name` pairs, comma separated. An entry without `=` approves
 * the exact host for whatever publisher the page binds to it. Anything that is
 * not a single normalized hostname — a wildcard, a scheme, a path, a port, an
 * IP, or a multi-label entry with an empty label — is dropped rather than
 * guessed, so a malformed list can only ever approve less, never more.
 */
export function parseApprovedPublisherEntries(value: string | null | undefined): PublisherTrustEntry[] {
  if (!value?.trim()) return [];
  const entries: PublisherTrustEntry[] = [];
  const seen = new Set<string>();
  for (const rawItem of value.split(",")) {
    const item = rawItem.trim();
    if (!item) continue;
    const [rawHost, ...rest] = item.split("=");
    const host = normalizeHostname(rawHost ?? "");
    if (!host) continue;
    if (/[/\\:@*_[\]]/.test(host)) continue;
    if (!host.includes(".")) continue;
    if (/^\d+$/.test(host.split(".").pop() ?? "")) continue;
    const organizer = rest.join("=");
    const organizerKey = normalizePublisherName(organizer);
    if (organizer.trim() && !organizerKey) continue;
    if (seen.has(host)) continue;
    seen.add(host);
    entries.push({ host, organizerKey });
  }
  return entries;
}

export function readApprovedPublisherEntries(
  env: NodeJS.ProcessEnv = process.env,
): PublisherTrustEntry[] {
  return parseApprovedPublisherEntries(env[PUBLISHER_TRUST_ENV]);
}

function validAliasHost(host: string | null): host is string {
  if (!host) return false;
  if (/[/\\:@*_[\]]/.test(host)) return false;
  if (!host.includes(".")) return false;
  return !/^\d+$/.test(host.split(".").pop() ?? "");
}

/**
 * A JSON array of `{ host, declaredPublisher, canonicalOrganizer, scope }`
 * records. JSON rather than a separator format because a declared publisher is a
 * page breadcrumb that can itself contain `=`, `,`, `|` or spaces. Anything that
 * does not parse, is not an array, or is not an object carrying those three
 * non-empty fields yields no record, so a malformed list can only approve less.
 */
export function parsePublisherAliasEntries(value: string | null | undefined): PublisherAliasEntry[] {
  if (!value?.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries: PublisherAliasEntry[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const host = typeof record.host === "string" ? normalizeHostname(record.host) : null;
    if (!validAliasHost(host)) continue;
    const declaredPublisher = typeof record.declaredPublisher === "string" ? record.declaredPublisher.trim() : "";
    const canonicalOrganizer = typeof record.canonicalOrganizer === "string" ? record.canonicalOrganizer.trim() : "";
    if (!normalizePublisherName(declaredPublisher) || !normalizePublisherName(canonicalOrganizer)) continue;
    const dedupeKey = `${host}|${normalizePublisherName(declaredPublisher)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const scope = typeof record.scope === "string" ? record.scope.trim().slice(0, 300) : "";
    const policyVersion = typeof record.policyVersion === "string" && record.policyVersion.trim()
      ? record.policyVersion.trim().slice(0, 64)
      : PUBLISHER_ALIAS_POLICY_VERSION;
    entries.push({ host, declaredPublisher, canonicalOrganizer, scope, policyVersion });
  }
  return entries;
}

export function readApprovedPublisherAliases(
  env: NodeJS.ProcessEnv = process.env,
): PublisherAliasEntry[] {
  return parsePublisherAliasEntries(env[PUBLISHER_ALIAS_ENV]);
}

/**
 * An alias narrows an approval, it never expands one: it is consulted only after
 * this exact host already carries an operator record, it matches the page's
 * declared publisher as a whole normalized string — no suffix, prefix or
 * substring — and its own canonical organizer must equal the organizer that host
 * record names. So a record can extend an approval only to one exact publisher
 * string, for the organizer the operator already approved on that exact host.
 */
function findPublisherAlias(
  aliases: readonly PublisherAliasEntry[],
  host: string,
  declaredKey: string,
  organizerKey: string,
): PublisherAliasEntry | null {
  return aliases.find((alias) => {
    const aliasHost = normalizeHostname(alias.host);
    if (aliasHost !== host) return false;
    if (normalizePublisherName(alias.declaredPublisher) !== declaredKey) return false;
    return normalizePublisherName(alias.canonicalOrganizer) === organizerKey;
  }) ?? null;
}

/**
 * Publisher trust is an operator fact, never a page fact. Nothing a document
 * says about itself — `og:site_name`, JSON-LD `publisher`, a self-referential
 * organization URL, a `<link rel="canonical">` or a copyright footer — can make
 * it trusted here; those signals are what a copycat page can forge. An exact
 * host record is required, and when that record names an organizer the page must
 * declare that organizer itself or one alias record's exact publisher string for
 * the same organizer.
 */
export function evaluatePublisherTrust(input: {
  host: string | null | undefined;
  declaredPublisher?: string | null;
  entries: readonly PublisherTrustEntry[];
  aliases?: readonly PublisherAliasEntry[];
}): PublisherTrustDecision {
  const host = input.host ? normalizeHostname(input.host) : null;
  if (!host) {
    return UNTRUSTED(null, "publisher_host_unreadable",
      "The source has no readable host, so no publisher record can be checked.", "unknown");
  }
  if (!input.entries.length) {
    return UNTRUSTED(host, "allowlist_not_configured",
      "No publisher host has been approved by an operator, so nothing can be trusted.", "unknown");
  }
  const entry = input.entries.find((candidate) => candidate.host === host) ?? null;
  if (!entry) {
    return UNTRUSTED(host, "no_approved_publisher_record",
      "This exact host has no approved publisher record, so the page is not an organizer's own site.", "unknown");
  }
  if (entry.organizerKey === null) {
    return {
      trusted: true, state: "verified", ruleId: "approved_publisher_domain",
      reason: "An operator approved this exact host as a publisher.", host, entry, alias: null,
    };
  }
  const declared = normalizePublisherName(input.declaredPublisher ?? null);
  if (!declared) {
    return UNTRUSTED(host, "approved_publisher_organizer_undeclared",
      "This host is approved for a named organizer, but the page declares no publisher to bind it to.", "ambiguous");
  }
  if (declared !== entry.organizerKey) {
    const alias = findPublisherAlias(input.aliases ?? [], host, declared, entry.organizerKey);
    if (alias) {
      return {
        trusted: true, state: "verified", ruleId: "approved_publisher_alias",
        reason: "An operator approved this exact host for this exact declared publisher, "
          + "and the alias resolves to the organizer the host record already names.",
        host, entry, alias,
      };
    }
    return UNTRUSTED(host, "approved_publisher_organizer_mismatch",
      "This host is approved for a different organizer than the one the page declares.", "ambiguous");
  }
  return {
    trusted: true, state: "verified", ruleId: "approved_publisher_domain",
    reason: "An operator approved this exact host for the organizer the page declares.", host, entry, alias: null,
  };
}

export function resolvePublisherTrust(input: {
  host: string | null | undefined;
  declaredPublisher?: string | null;
  env?: NodeJS.ProcessEnv;
}): PublisherTrustDecision {
  const env = input.env ?? process.env;
  return evaluatePublisherTrust({
    host: input.host,
    declaredPublisher: input.declaredPublisher ?? null,
    entries: readApprovedPublisherEntries(env),
    aliases: readApprovedPublisherAliases(env),
  });
}
