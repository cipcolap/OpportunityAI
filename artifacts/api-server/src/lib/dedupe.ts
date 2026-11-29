export type DuplicateCandidate = {
  title: string;
  organizerName: string;
  officialUrl: string;
};

export type DuplicateDecision = "same" | "possible_duplicate" | "distinct";

export type DuplicateLevel =
  | "exact_duplicate"
  | "probable_duplicate"
  | "possible_duplicate"
  | "distinct";

export type DuplicateEvaluation = {
  decision: DuplicateDecision;
  reasons: string[];
};

export function normalizeIdentity(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function canonicalUrl(value: string): string | null {
  try {
    const url = new URL(value);
    url.hash = "";
    for (const key of [...url.searchParams.keys()]) {
      if (/^(?:utm_.+|fbclid|gclid|mc_cid|mc_eid)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

function withoutYears(identity: string): string {
  return identity.replace(/\b(?:19|20)\d{2}\b/g, " ").replace(/\s+/g, " ").trim();
}

type IdentityFlags = {
  sameTitle: boolean;
  sameOrganizer: boolean;
  sameUrl: boolean;
  yearVariant: boolean;
};

function compareIdentity(candidate: DuplicateCandidate, existing: DuplicateCandidate): IdentityFlags {
  const candidateTitle = normalizeIdentity(candidate.title);
  const existingTitle = normalizeIdentity(existing.title);
  const candidateOrganizer = normalizeIdentity(candidate.organizerName);
  const existingOrganizer = normalizeIdentity(existing.organizerName);
  const candidateUrl = canonicalUrl(candidate.officialUrl);
  const existingUrl = canonicalUrl(existing.officialUrl);
  const sameTitle = Boolean(candidateTitle) && candidateTitle === existingTitle;
  const sameOrganizer = Boolean(candidateOrganizer) && candidateOrganizer === existingOrganizer;
  return {
    sameTitle,
    sameOrganizer,
    sameUrl: Boolean(candidateUrl) && candidateUrl === existingUrl,
    yearVariant: sameOrganizer && !sameTitle && withoutYears(candidateTitle) === withoutYears(existingTitle),
  };
}

/**
 * Decides whether two records are the same opportunity. Only an exact identity
 * (normalized title + organizer + official URL) is safe to merge automatically.
 * Everything less certain stays separate and is surfaced as possible_duplicate.
 */
export function evaluateDuplicate(
  candidate: DuplicateCandidate,
  existing: DuplicateCandidate,
): DuplicateEvaluation {
  const flags = compareIdentity(candidate, existing);
  const reasons: string[] = [];

  if (flags.sameTitle && flags.sameOrganizer && flags.sameUrl) {
    return { decision: "same", reasons: ["Same normalized title, organizer, and official URL."] };
  }

  if (flags.sameUrl) {
    reasons.push("Same official URL with a different title or organizer.");
  }
  if (flags.sameTitle && flags.sameOrganizer && !flags.sameUrl) {
    reasons.push("Same normalized title and organizer, but a different official URL.");
  }
  if (flags.yearVariant) {
    reasons.push("Titles match after removing a year; editions may differ.");
  }
  if (flags.sameTitle && !flags.sameOrganizer) {
    reasons.push("Same title but a different organizer.");
  }

  return {
    decision: reasons.length ? "possible_duplicate" : "distinct",
    reasons,
  };
}

/**
 * Four-level classification for stored candidates. It never authorizes an
 * automatic merge; only exact_duplicate is safe to link.
 */
export function duplicateLevel(
  candidate: DuplicateCandidate,
  existing: DuplicateCandidate,
): DuplicateLevel {
  const flags = compareIdentity(candidate, existing);
  if (flags.sameTitle && flags.sameOrganizer && flags.sameUrl) return "exact_duplicate";
  if (flags.sameUrl || (flags.sameTitle && flags.sameOrganizer)) return "probable_duplicate";
  if (flags.yearVariant || (flags.sameTitle && !flags.sameOrganizer)) return "possible_duplicate";
  return "distinct";
}
