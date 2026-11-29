import { isCurrentFactKey } from "./claims.ts";

export type AuthorityTier =
  | "official_primary"
  | "official_secondary"
  | "third_party_structured"
  | "third_party_unverified"
  | "unknown";

export type AuthorityRuleId =
  | "organizer_primary_page"
  | "operator_confirmed_primary_page"
  | "organizer_secondary_property"
  | "institutional_publisher"
  | "affiliated_partner"
  | "structured_database"
  | "established_news"
  | "unverified_secondary"
  | "insufficient_signals"
  | "fact_not_supported"
  | "fact_supported_by_source"
  | "publication_not_recorded"
  | "out_of_cycle";

export type AuthorityPageKind =
  | "program_page"
  | "procurement_notice"
  | "application_portal"
  | "official_pdf"
  | "faq"
  | "news"
  | "blog"
  | "social_post"
  | "directory";

export type OwnershipSignals = {
  publisherMetadata?: boolean;
  footerLegalEntity?: boolean;
  bylineAffiliation?: boolean;
  crossLinkFromPrimary?: boolean;
  organizerDomainAllowlist?: boolean;
  /**
   * The page binds a publisher identity to its own host in its own markup. This
   * is what the document says about itself, so it is never ownership on its own;
   * only an operator record is — either the host allowlist
   * (`organizerDomainAllowlist`) or a confirmation naming this exact page.
   */
  selfDeclaredPublisherIdentity?: boolean;
  /**
   * An operator confirmed that this exact host, canonical URL and declared
   * publisher belong to the organizer the host record names. It answers the
   * ownership question the page could not answer for itself; it is not a page
   * signal, and it grants no tier on its own — relevance, cycle, publication
   * date and the page's own role are still required.
   */
  operatorConfirmedOwnership?: boolean;
  /** Signals that are explicitly never sufficient for official authority. */
  domainOnly?: boolean;
  titleClaimsOfficial?: boolean;
  fetchedByAdapter?: boolean;
  searchProviderRank?: boolean;
};

export type AuthorityInput = {
  pageKind?: AuthorityPageKind | null;
  ownership: OwnershipSignals;
  relevance: { established: boolean; reason?: string };
  currentCycle: boolean | "undated" | "unknown";
  publishedAt?: Date | null;
  retrievedAt: Date;
  isPrimaryProgramPage?: boolean;
  isOrganizerControlledSecondary?: boolean;
  institutionalPublisher?: { ownsFundsOrAdministers: boolean; administersProgram: boolean } | null;
  affiliatedPartner?: { explicitAdministratorRole: boolean } | null;
  structuredDatabase?: { hasStructuredData: boolean; hasEditorialProcess: boolean } | null;
  newsArticle?: { namedByline: boolean; publicationDate: boolean; editorialOrganization: boolean } | null;
  syndicatedCopy?: boolean;
};

export type AuthorityEvaluation = {
  authority: AuthorityTier;
  ruleId: AuthorityRuleId;
  reason: string;
  preconditions: {
    ownership: boolean;
    relevance: boolean;
    currentCycle: boolean;
    publicationRecorded: boolean;
    factSupportEvaluated: boolean;
  };
};

export const NEGATIVE_AUTHORITY_SIGNALS = [
  "fetched_by_official_page_adapter",
  "search_provider_rank",
  "official_word_in_title_meta_or_url",
  "gov_edu_org_or_https_scheme",
  "application_form_or_donate_button",
  "link_from_directory_or_third_party",
  "press_release_repeat_without_ownership",
  "publisher_identity_declared_only_by_the_page",
] as const;

const OFFICIAL_TIERS = new Set<AuthorityTier>(["official_primary", "official_secondary"]);

export function authorityRank(tier: AuthorityTier): number {
  switch (tier) {
    case "official_primary":
      return 4;
    case "official_secondary":
      return 3;
    case "third_party_structured":
      return 2;
    case "third_party_unverified":
      return 1;
    default:
      return 0;
  }
}

export function isOfficialAuthority(tier: AuthorityTier): boolean {
  return OFFICIAL_TIERS.has(tier);
}

export function hasPageLevelOwnership(signals: OwnershipSignals): boolean {
  return Boolean(
    signals.publisherMetadata
    || signals.footerLegalEntity
    || signals.bylineAffiliation
    || signals.crossLinkFromPrimary
    || signals.organizerDomainAllowlist
    || signals.operatorConfirmedOwnership,
  );
}

function isClearlyThirdParty(input: AuthorityInput): boolean {
  return Boolean(
    input.structuredDatabase
    || input.newsArticle
    || input.pageKind === "news"
    || input.pageKind === "blog"
    || input.pageKind === "social_post"
    || input.pageKind === "directory",
  );
}

/**
 * Deterministic tier assignment. The first matching rule wins. A domain, TLD,
 * rank, title, or adapter is never evidence of ownership on its own, and a
 * missing precondition never yields an official tier.
 *
 * No T0/T1/T2 tier is granted without a declared publication date: an
 * undated-but-rolling program cycle proves currency, not publication, and
 * `retrievedAt` is never a substitute for a date the page declares.
 */
export function evaluateAuthority(input: AuthorityInput): AuthorityEvaluation {
  const ownership = hasPageLevelOwnership(input.ownership);
  const relevance = input.relevance.established;
  const cycleKnown = input.currentCycle === true || input.currentCycle === "undated";
  const publicationRecorded = Boolean(input.publishedAt);
  const preconditions = {
    ownership,
    relevance,
    currentCycle: cycleKnown,
    publicationRecorded,
    factSupportEvaluated: false,
  };

  if (input.pageKind === "directory") {
    return {
      authority: "third_party_unverified",
      ruleId: "unverified_secondary",
      reason: "Directory or listing pages are discovery surfaces, not evidence.",
      preconditions,
    };
  }

  if (!relevance) {
    return {
      authority: isClearlyThirdParty(input) ? "third_party_unverified" : "unknown",
      ruleId: isClearlyThirdParty(input) ? "unverified_secondary" : "insufficient_signals",
      reason: input.relevance.reason ?? "The page is not established as being about this opportunity.",
      preconditions,
    };
  }

  const officialEligible = ownership && cycleKnown && publicationRecorded && !input.syndicatedCopy;
  const claimsOfficialRole = Boolean(
    input.isPrimaryProgramPage
    || input.isOrganizerControlledSecondary
    || (input.institutionalPublisher?.ownsFundsOrAdministers && input.institutionalPublisher.administersProgram)
    || input.affiliatedPartner?.explicitAdministratorRole,
  );

  if (
    ownership && cycleKnown && !input.syndicatedCopy
    && !publicationRecorded && claimsOfficialRole && !isClearlyThirdParty(input)
  ) {
    return {
      authority: "unknown",
      ruleId: "publication_not_recorded",
      reason: "Ownership and cycle are established, but the page declares no publication date.",
      preconditions,
    };
  }

  if (officialEligible && input.isPrimaryProgramPage) {
    /**
     * The rule id records *which* operator record answered for ownership, so a
     * later withdrawal can find the rows that depended on a page confirmation
     * rather than on the host allowlist. Page-proven ownership keeps its own id.
     */
    const operatorConfirmed = Boolean(input.ownership.operatorConfirmedOwnership)
      && !input.ownership.organizerDomainAllowlist;
    return {
      authority: "official_primary",
      ruleId: operatorConfirmed ? "operator_confirmed_primary_page" : "organizer_primary_page",
      reason: operatorConfirmed
        ? "An operator confirmed this exact page belongs to the organizer, and it is that organizer's primary opportunity document for the current cycle."
        : "Ownership is page-proven and this is the organizer's primary opportunity document for the current cycle.",
      preconditions,
    };
  }

  if (officialEligible && input.isOrganizerControlledSecondary) {
    return {
      authority: "official_secondary",
      ruleId: "organizer_secondary_property",
      reason: "Ownership is page-proven and the page is an organizer-controlled secondary property.",
      preconditions,
    };
  }

  if (
    officialEligible
    && input.institutionalPublisher?.ownsFundsOrAdministers
    && input.institutionalPublisher.administersProgram
  ) {
    return {
      authority: "official_secondary",
      ruleId: "institutional_publisher",
      reason: "The publisher owns, funds, or administers the program and states that role on the page.",
      preconditions,
    };
  }

  if (officialEligible && input.affiliatedPartner?.explicitAdministratorRole) {
    return {
      authority: "official_secondary",
      ruleId: "affiliated_partner",
      reason: "The page explicitly identifies an administrator or co-organizer role.",
      preconditions,
    };
  }

  if (
    input.structuredDatabase?.hasStructuredData
    && input.structuredDatabase.hasEditorialProcess
    && cycleKnown
    && publicationRecorded
  ) {
    return {
      authority: "third_party_structured",
      ruleId: "structured_database",
      reason: "Structured third-party database with a visible editorial process; not organizer-controlled.",
      preconditions,
    };
  }

  if (
    !input.syndicatedCopy
    && cycleKnown
    && publicationRecorded
    && input.newsArticle?.namedByline
    && input.newsArticle.publicationDate
    && input.newsArticle.editorialOrganization
  ) {
    return {
      authority: "third_party_structured",
      ruleId: "established_news",
      reason: "Named-byline news report with a publication date and editorial organization.",
      preconditions,
    };
  }

  if (isClearlyThirdParty(input)) {
    return {
      authority: "third_party_unverified",
      ruleId: "unverified_secondary",
      reason: "Third-party page without sufficient ownership, cycle, or editorial evidence.",
      preconditions,
    };
  }

  return {
    authority: "unknown",
    ruleId: "insufficient_signals",
    reason: "Ownership, relevance, or the current program cycle cannot be established.",
    preconditions,
  };
}

/**
 * Authority is per document and per fact. A source that is T0 for its own
 * program page still has no authority over a fact it does not explicitly state,
 * and a prior-edition page cannot supply a current-fact value.
 */
export function evaluateFactAuthority(input: {
  authority: AuthorityTier;
  factKey: string;
  factExplicitlySupported: boolean;
  currentCycle: boolean | "undated" | "unknown";
}): { authority: AuthorityTier; ruleId: AuthorityRuleId; reason: string } {
  if (!input.factExplicitlySupported) {
    return {
      authority: "unknown",
      ruleId: "fact_not_supported",
      reason: "The source does not explicitly state this fact.",
    };
  }
  if (isCurrentFactKey(input.factKey) && input.currentCycle !== true && input.currentCycle !== "undated") {
    return {
      authority: "unknown",
      ruleId: "out_of_cycle",
      reason: "The page's current program cycle is not established for this time-sensitive fact.",
    };
  }
  return {
    authority: input.authority,
    ruleId: "fact_supported_by_source",
    reason: "The source explicitly states this fact and holds this tier for it.",
  };
}

/**
 * A program cycle is undated when the page says so about *applications*. A
 * schedule word in the description of the work is not a schedule: a center that
 * offers "ongoing cancer studies" or funds "rolling" reviews of grant proposals
 * has said nothing about when its applications close, and reading it as a rolling
 * cycle would let one word in a duty list decide the currency of the whole page.
 */
const ROLLING_APPLICATIONS = /\b(?:rolling\s+(?:admissions?|applications?|review|basis)|admissions?\s+are\s+rolling|applications?\s+(?:are|is|can\s+be|will\s+be)\s+(?:accepted|reviewed|considered)\s+(?:at\s+any\s+time|on\s+a\s+rolling\s+basis|year[- ]round|continuously)|accept(?:s|ing|ed|ance)?\s+(?:of\s+)?applications?\s+(?:at\s+any\s+time|on\s+a\s+rolling\s+basis|year[- ]round|continuously)|year[- ]round\s+applications?|applications?\s+accepted\s+(?:at\s+any\s+time|year[- ]round)|always\s+open|no\s+(?:fixed\s+)?deadline)\b/i;

export function detectCurrentCycle(text: string, retrievedAt: Date): {
  state: boolean | "undated" | "unknown";
  reason: string;
} {
  if (ROLLING_APPLICATIONS.test(text)) {
    return { state: "undated", reason: "The page describes its applications as rolling or always open." };
  }
  const years = new Set<number>();
  for (const match of text.matchAll(/\b(19|20)\d{2}\b/g)) {
    years.add(Number(match[0]));
  }
  const year = retrievedAt.getUTCFullYear();
  if (years.has(year) || years.has(year + 1)) {
    return { state: true, reason: "The page references the current or upcoming program year." };
  }
  return { state: "unknown", reason: "No current or upcoming program year was found." };
}

/**
 * What a page *is*, decided from its structure and substance rather than from a
 * phrase it happens to contain. A program page links to its own portal and says
 * "Apply Now!" — that made every such page a portal, which is a role claim about
 * a submission workflow the page never was. The URL being the workflow, or a page
 * whose whole content is a login, form or upload, still decides `application_
 * portal`; a program's own description is `program_page`.
 */
const PORTAL_PATH = /\/(?:apply|applications?|portal|login|log[- ]?in|signin|sign[- ]?in|register|submission)(?:[/?#]|$)/i;
const PORTAL_WORKFLOW = /\b(?:log\s+in|sign\s+in|create\s+(?:an|your)\s+account|username|password|submit\s+your\s+application|application\s+form|upload\s+(?:your|the|documents|transcript)|complete\s+(?:the|your)\s+application|application\s+status)\b/i;
const PROGRAM_SUBJECT = /\b(?:program(?:me)?|fellowship|internship|scholarship|summer\s+research)\b/i;
const PROGRAM_CONTENT = /\b(?:eligib\w+|deadline|stipend|who\s+(?:may|can)\s+apply|how\s+to\s+apply|application\s+(?:requirements|process|instructions)|program\s+(?:overview|description|dates|benefits|faq)|research\s+(?:projects|labs|experience|areas)|supports?\s+(?:\d+|undergraduate|graduate|student))\b/i;

function isSubstantiveProgramPage(text: string): boolean {
  return text.length >= 400 && PROGRAM_SUBJECT.test(text) && PROGRAM_CONTENT.test(text);
}

export function detectPageKind(input: {
  classification?: string | null;
  url?: string | null;
  title?: string | null;
  text?: string | null;
}): AuthorityPageKind | null {
  const classification = (input.classification ?? "").toLowerCase();
  if (classification === "directory") return "directory";
  if (classification === "procurement_notice") return "procurement_notice";
  if (classification === "news") return "news";
  if (classification === "blog") return "blog";
  const title = (input.title ?? "").toLowerCase();
  const text = (input.text ?? "").toLowerCase();
  const path = (() => {
    try {
      return input.url ? new URL(input.url).pathname.toLowerCase() : "";
    } catch {
      return "";
    }
  })();
  if (/\b(?:faq|frequently asked questions)\b/.test(title) || /\/faq(?:\/|$)/.test(path)) return "faq";
  if (PORTAL_PATH.test(path)) return "application_portal";
  if (/\/news(?:\/|$)/.test(path)) return "news";
  if (/\/blog(?:\/|$)/.test(path)) return "blog";
  if (/(?:^|\/)(?:pdf|documents)\/[^/]+\.pdf$/.test(path)) return "official_pdf";
  const substantive = isSubstantiveProgramPage(text);
  if (PORTAL_WORKFLOW.test(text) && !substantive) return "application_portal";
  if (substantive) return "program_page";
  return null;
}
