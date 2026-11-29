import { isOfficialAuthority, type AuthorityPageKind, type AuthorityTier, type OwnershipSignals } from "./authority.ts";
import type { OperatorOwnershipDecision } from "./operator-ownership.ts";
import type { PublisherTrustDecision } from "./publisher-trust.ts";

export const PUBLICATION_POLICY_VERSION = "publication-v3";

export type SourceVisibility = "public" | "run_private";

export const REUSE_POLICIES = ["link_only", "quote_only", "excerpt"] as const;
export type ReusePolicy = (typeof REUSE_POLICIES)[number];

/**
 * The six axes a published opportunity is described by. They are deliberately
 * separate: none of them is inherited from another, and a policy decision on one
 * axis never rewrites another. `source_documents` text is readable only by the
 * ingestion path that stored it, and `fact_claims` are gated per fact by
 * `evaluateFactAuthority`, so neither needs a decision here.
 */
export const VISIBILITY_AXES = {
  card: "opportunities row plus the catalog predicate in domain.ts",
  discoveryRecord: "candidate_discoveries, always owner-run-only",
  document: "source_documents.textContent, never projected to a reader",
  claims: "fact_claims, gated per fact by authority and per source by visibility",
  reusePolicy: "opportunity_sources.reuse_policy, decides readable content",
  verification: "authority plus availability/eligibility status, never a visibility input",
} as const;

/** Discovery rows carry the user's query and provider snippet, so they never leave the owner's runs. */
export const DISCOVERY_RECORD_VISIBILITY = "owner_run_only";

export type PublicationRuleId =
  | "official_source_published"
  | "operator_authorized_catalog_published"
  | "operator_catalog_withdrawn"
  | "terms_not_allowed"
  | "reuse_policy_unknown"
  | "publisher_not_trusted"
  | "operator_ownership_withdrawn"
  | "authority_not_official"
  | "cycle_not_established"
  | "publication_not_recorded"
  | "revocation_in_force"
  | "restricted_by_caller"
  | "hold_current_visibility";

export type OperatorCatalogGrant = {
  sourceKey: "jasa";
  scope: "ingest_and_display";
  authorized: boolean;
  approvedAt: string;
};

/** Every rule that can stop a grant, each with its own recorded reason. */
type BlockingRuleId = Exclude<
  PublicationRuleId,
  "official_source_published" | "operator_authorized_catalog_published" | "hold_current_visibility" | "restricted_by_caller"
>;

export type PublicationFacts = {
  /** Source Registry terms status for the adapter that produced the document. */
  termsStatus?: string | null;
  reusePolicy: string;
  /** Tier already computed by `evaluateAuthority`; this policy never recomputes or raises it. */
  authority: AuthorityTier;
  currentCycle: boolean | "undated" | "unknown";
  /** Publication date the page itself declared, never `retrievedAt`. */
  publishedAt?: Date | null;
  /** Visibility the source row carries before this decision. */
  currentVisibility: string;
  /** A caller that requires the source to stay run-scoped is always honoured. */
  restrictToRun?: boolean;
  /**
   * Publisher trust from the operator-approved host records. Required: an
   * untrusted or missing record blocks a grant and takes a published source back
   * down, because the approval is operator state rather than one page's claim.
   */
  publisherTrust: PublisherTrustDecision | null;
  /**
   * The operator's ownership confirmation for this exact page, when one was
   * consulted. It is operator state, so withdrawing it takes a published source
   * back down — but only one whose authority rested on it.
   */
  operatorOwnership?: OperatorOwnershipDecision | null;
  /** The authority rule the row's tier rests on, which names the basis of ownership. */
  authorityRuleId?: string | null;
  /** An audited revocation is in force for this source and no operator has re-approved it. */
  revoked?: boolean;
  /** Narrow operator permission for a structured catalog, never an official-source substitute. */
  operatorCatalogGrant?: OperatorCatalogGrant | null;
};

export type PublicationDecision = {
  visibility: SourceVisibility;
  ruleId: PublicationRuleId;
  reason: string;
  /** True only when this call is what moved the source into `public`. */
  granted: boolean;
};

const HOLD_REASONS: Record<BlockingRuleId, string> = {
  operator_catalog_withdrawn: "The operator authorization this catalog publication rested on is no longer in force.",
  terms_not_allowed: "The Source Registry does not allow this provider's content to be catalogued.",
  reuse_policy_unknown: "The source has no known reuse policy, so nothing may be published.",
  publisher_not_trusted: "No operator has approved this publisher's host, so the page is not the organizer's own site.",
  operator_ownership_withdrawn: "The operator confirmation this page's ownership rested on is no longer in force.",
  authority_not_official: "The source holds no official tier, so it cannot enter the shared catalog.",
  cycle_not_established: "The program cycle is unknown, so the page cannot be published as current.",
  publication_not_recorded: "The page declares no publication date, so it is not a publication record.",
  revocation_in_force: "A recorded revocation is still in force, so only an operator re-approval can publish this source again.",
};

/**
 * An official tier granted on an operator's page confirmation rests on operator
 * state, so withdrawing the confirmation is a policy change rather than fetch
 * noise. `authorityRuleId` is the basis the row's tier rests on — the fresh
 * evaluation while it still holds an official tier, otherwise the rule the
 * published row was granted on — because a re-fetch after a withdrawal no longer
 * computes the rule it was published under.
 */
function ownershipWithdrawn(input: PublicationFacts): boolean {
  return input.authorityRuleId === "operator_confirmed_primary_page" && !input.operatorOwnership?.confirmed;
}

/**
 * The blocking rules whose fact belongs to the registry or an operator rather
 * than to one retrieved page, in reporting order. A page cannot argue its way
 * out of these, and changing one of them is a policy change, not fetch noise.
 */
function policyObjection(input: PublicationFacts): BlockingRuleId | null {
  if (input.termsStatus === "restricted" || input.termsStatus === "unknown") return "terms_not_allowed";
  if (!(REUSE_POLICIES as readonly string[]).includes(input.reusePolicy)) return "reuse_policy_unknown";
  if (!input.publisherTrust?.trusted) return "publisher_not_trusted";
  if (ownershipWithdrawn(input)) return "operator_ownership_withdrawn";
  return null;
}

function authorizedCatalog(input: PublicationFacts): boolean {
  const grant = input.operatorCatalogGrant;
  return grant?.sourceKey === "jasa"
    && grant.scope === "ingest_and_display"
    && grant.authorized === true
    && Number.isFinite(Date.parse(grant.approvedAt));
}

/**
 * The single publication decision used by every ingestion path.
 *
 * A failed page-side precondition blocks a grant and leaves the row as it is, so
 * a re-fetch can neither publish nor unpublish on the strength of one retrieval.
 * A failed policy-side precondition — a registry terms statement, a reuse policy,
 * publisher trust — also takes an already published source back to `run_private`,
 * because those facts are operator or registry state rather than one page's
 * noise: this is how a later terms change reaches a source that was allowed when
 * it was first fetched. A source whose terms were never stated (`null`) is not a
 * terms change, so it holds — but every policy axis is still consulted for a
 * published row, so an unstated fact never hides a withdrawn approval.
 * A recorded revocation is never undone by this function: the source stays
 * private until an operator re-approves it. Missing metadata is a failure, not a
 * neutral case: the safe default is `run_private`, which is also the column
 * default.
 */
export function evaluateSourcePublication(input: PublicationFacts): PublicationDecision {
  const wasPublished = input.currentVisibility === "public";
  const locked = Boolean(input.revoked);

  /**
   * `policySide` marks a fact the operator or the Source Registry owns, as
   * opposed to one read off a single page. Only the former may take a published
   * source back down; a locked source goes to the safe state whatever follows.
   */
  const block = (ruleId: BlockingRuleId, policySide: boolean): PublicationDecision => {
    const revoke = policySide || locked;
    return {
      visibility: revoke || !wasPublished ? "run_private" : "public",
      ruleId,
      reason: revoke && wasPublished
        ? `${HOLD_REASONS[ruleId]} It is published, so the source is taken back down.`
        : HOLD_REASONS[ruleId],
      granted: false,
    };
  };

  if (input.restrictToRun) {
    return {
      visibility: wasPublished ? "public" : "run_private",
      ruleId: "restricted_by_caller",
      reason: "The caller required this source to stay run-scoped.",
      granted: false,
    };
  }
  if (locked) return block("revocation_in_force", true);
  if (wasPublished && input.authorityRuleId === "operator_authorized_catalog_published" && !authorizedCatalog(input)) {
    return block("operator_catalog_withdrawn", true);
  }
  if (authorizedCatalog(input)) {
    if (input.termsStatus !== "allowed") return block("terms_not_allowed", true);
    if (!(REUSE_POLICIES as readonly string[]).includes(input.reusePolicy)) return block("reuse_policy_unknown", true);
    return {
      visibility: "public",
      ruleId: "operator_authorized_catalog_published",
      reason: "An operator authorized this JASA catalog record for ingestion and display; it is not presented as organizer-owned evidence.",
      granted: !wasPublished,
    };
  }
  if (wasPublished) {
    /**
     * Every fact the operator or the registry owns is consulted for a published
     * row, in the order the chain below would report them. Without this, the
     * first blocking fact — one that only holds a published row, such as terms
     * nobody ever stated — would hide a withdrawn publisher approval or a
     * registry objection recorded later, because the chain stops at its first
     * failure.
     */
    const objection = policyObjection(input);
    if (objection) return block(objection, true);
  }
  if (input.termsStatus !== "allowed") {
    // The Source Registry's own vocabulary is `allowed | restricted | unknown`;
    // either objection is a statement the registry made, so it reaches a source
    // that was already published. `null` is no statement at all.
    const registryObjected = input.termsStatus === "restricted" || input.termsStatus === "unknown";
    return block("terms_not_allowed", registryObjected);
  }
  if (!(REUSE_POLICIES as readonly string[]).includes(input.reusePolicy)) return block("reuse_policy_unknown", true);
  if (!input.publisherTrust?.trusted) return block("publisher_not_trusted", true);
  if (ownershipWithdrawn(input)) return block("operator_ownership_withdrawn", true);
  if (!isOfficialAuthority(input.authority)) return block("authority_not_official", false);
  if (input.currentCycle === "unknown") return block("cycle_not_established", false);
  if (!(input.publishedAt instanceof Date) || Number.isNaN(input.publishedAt.getTime())) {
    return block("publication_not_recorded", false);
  }

  return {
    visibility: "public",
    ruleId: "official_source_published",
    reason: "Registry terms allow cataloguing, an operator trusts the publisher, and the page is an official publication record for a known cycle.",
    granted: !wasPublished,
  };
}

/**
 * Publication metadata a page declares about itself. Every field is a literal
 * reading of the fetched document: a bare URL, a domain, an adapter key, a
 * search rank or a name that only appears in prose is never enough.
 */
export type PagePublicationSignals = {
  host: string;
  /** Date the page declares for itself, from its own metadata. */
  publishedAt: Date | null;
  publishedAtOrigin: "article_meta" | "jsonld" | "document_history" | null;
  /** Publisher name declared in page metadata or structured data. */
  declaredPublisher: string | null;
  /** The page names an organization URL that resolves back to this exact host. */
  selfReferentialIdentity: boolean;
  /** `<link rel="canonical">` points at this page on this host. */
  selfCanonical: boolean;
  /** An imprint, legal entity or copyright statement is present on the page. */
  legalEntityDeclared: boolean;
};

export const EMPTY_PAGE_PUBLICATION_SIGNALS: PagePublicationSignals = {
  host: "",
  publishedAt: null,
  publishedAtOrigin: null,
  declaredPublisher: null,
  selfReferentialIdentity: false,
  selfCanonical: false,
  legalEntityDeclared: false,
};

/**
 * Ownership needs two independent things: an operator-approved record for this
 * exact host, and a page that binds its declared publisher to that host. The
 * second half alone is what a copycat page can forge — metadata, JSON-LD, a
 * canonical link and a copyright footer are all written by the page itself — so
 * those are reported as `selfDeclaredPublisherIdentity`, which authority treats
 * as evidence about the document and never as ownership.
 *
 * When the page cannot bind its own identity, an operator's confirmation naming
 * this exact host, URL and declared publisher can answer the ownership question
 * instead. It is reported as its own signal, never written into
 * `selfReferentialIdentity` or into `organizerDomainAllowlist`: the page's own
 * claim and the operator's statement stay distinguishable in the audit trail,
 * and a page that does prove its own identity keeps the page-proven rule.
 */
export function deriveOwnershipSignals(
  signals: PagePublicationSignals,
  trust: PublisherTrustDecision | null,
  operatorOwnership?: OperatorOwnershipDecision | null,
): OwnershipSignals {
  const hostBound = signals.selfReferentialIdentity;
  const verified = Boolean(trust?.trusted) && hostBound;
  const operatorConfirmed = Boolean(operatorOwnership?.confirmed)
    && !verified
    && signals.selfCanonical
    && Boolean(signals.declaredPublisher);
  return {
    organizerDomainAllowlist: verified,
    operatorConfirmedOwnership: operatorConfirmed,
    publisherMetadata: false,
    footerLegalEntity: false,
    bylineAffiliation: false,
    crossLinkFromPrimary: false,
    selfDeclaredPublisherIdentity: !verified && hostBound && Boolean(signals.declaredPublisher),
  };
}

const ORGANIZER_PRIMARY_PAGE_KINDS: readonly (AuthorityPageKind | null)[] = [null, "program_page", "procurement_notice"];
const ORGANIZER_SECONDARY_PAGE_KINDS: readonly AuthorityPageKind[] = ["faq", "official_pdf", "application_portal"];

/**
 * The official-role claim comes from an operator-trusted host, the host-bound
 * identity the page declares, and the page's own role on that host. A
 * third-party surface (directory, news, blog, social post) never receives a role
 * claim from these signals, and neither does a page on an unapproved host.
 *
 * An operator confirmation stands in for the host-bound identity, and only for a
 * substantive program page or structured procurement notice: the operator
 * confirmed one primary document, not a portal, a PDF or a FAQ, and not a page
 * whose kind could not be read at all. It never yields a secondary-property role.
 */
export function deriveOfficialRoleClaims(
  signals: PagePublicationSignals,
  pageKind: AuthorityPageKind | null,
  trust: PublisherTrustDecision | null,
  operatorOwnership?: OperatorOwnershipDecision | null,
): { isPrimaryProgramPage: boolean; isOrganizerControlledSecondary: boolean } {
  const declared = Boolean(signals.declaredPublisher);
  const hostBound = signals.selfReferentialIdentity && declared;
  const operatorConfirmed = Boolean(operatorOwnership?.confirmed) && declared
    && (pageKind === "program_page" || pageKind === "procurement_notice");
  if (!trust?.trusted || !signals.selfCanonical || (!hostBound && !operatorConfirmed)) {
    return { isPrimaryProgramPage: false, isOrganizerControlledSecondary: false };
  }
  if (!hostBound) {
    return { isPrimaryProgramPage: operatorConfirmed, isOrganizerControlledSecondary: false };
  }
  return {
    isPrimaryProgramPage: ORGANIZER_PRIMARY_PAGE_KINDS.includes(pageKind),
    isOrganizerControlledSecondary: pageKind !== null && ORGANIZER_SECONDARY_PAGE_KINDS.includes(pageKind),
  };
}

export type CardProseTier = "full" | "quote" | "attribution";

/**
 * How much of a source's text a reader who reached the card through the shared
 * catalog may see: substantial prose only under `excerpt`, one verbatim quote
 * under `quote_only`, and attribution alone under `link_only`.
 */
export function cardProseTierFor(reusePolicy: string): CardProseTier {
  if (reusePolicy === "excerpt") return "full";
  if (reusePolicy === "quote_only") return "quote";
  return "attribution";
}
