export function locationLabel(countries?: string[] | null): string {
  const named = (countries ?? []).map(country => country.trim()).filter(Boolean);
  return named.length ? named.slice(0, 2).join(', ') : 'Unknown';
}

// An HTML <title> puts the page-specific name first and the site identity after
// " | ". Only the trailing site segments are dropped; the full retrieved title
// stays visible in the page's Sources & evidence list.
export function programTitle(rawTitle: string): string {
  const full = rawTitle.trim();
  if (!full) return 'Untitled opportunity';
  const name = full.split(' | ')[0].trim();
  return name || full;
}

export function applicationPlanTitle(rawTitle: string): string {
  return programTitle(rawTitle.replace(/^Application plan · /, '').trim());
}

// eligibilityStatus records where a stated requirement came from, never whether
// this student meets it (fact-projection.ts:627-629).
export function sourceEligibilityLabel(eligibilityStatus: string): string {
  if (eligibilityStatus === 'verified') return 'Requirements from official source';
  if (eligibilityStatus === 'unverified') return 'Requirement source unconfirmed';
  return 'No eligibility requirements extracted';
}

export const APPLICATION_STATUSES = [
  'OPEN_NOW',
  'ROLLING_ADMISSIONS',
  'OPENING_SOON',
  'UPCOMING_CYCLE',
  'CLOSED',
  'EXPIRED',
  'UNVERIFIED',
  'NOT_AN_OPPORTUNITY',
] as const;

export type ApplicationStatus = typeof APPLICATION_STATUSES[number];

// 'open' and 'closed' are only reachable when an organizer-controlled page
// states a deadline (fact-projection.ts:631-638). Neither proves that
// applications are being accepted.
export function availabilityLabel(availabilityStatus: string): string {
  if (availabilityStatus === 'open') return 'Stated deadline ahead';
  if (availabilityStatus === 'closed') return 'Stated deadline passed';
  const labels: Record<ApplicationStatus, string> = {
    OPEN_NOW: 'Open now',
    ROLLING_ADMISSIONS: 'Rolling admissions',
    OPENING_SOON: 'Opening soon',
    UPCOMING_CYCLE: 'Upcoming cycle',
    CLOSED: 'Closed',
    EXPIRED: 'Expired',
    UNVERIFIED: 'Source only',
    NOT_AN_OPPORTUNITY: 'Not an opportunity',
  };
  return labels[availabilityStatus as ApplicationStatus] ?? 'Source only';
}

export function availabilityNote(availabilityStatus: string): string {
  if (availabilityStatus === 'open') {
    return 'An official source page states a deadline that has not passed. That is not confirmation that applications are being accepted, and this program has not been independently verified.';
  }
  if (availabilityStatus === 'closed') {
    return 'An official source page states a deadline that has already passed. The current application window has not been confirmed, and this program has not been independently verified.';
  }
  const notes: Record<ApplicationStatus, string> = {
    OPEN_NOW: 'The catalog record states that applications are open. Confirm current acceptance and all details with the organizer; this record has not been independently verified.',
    ROLLING_ADMISSIONS: 'The catalog record states that admissions are rolling. The current application window has not been independently verified.',
    OPENING_SOON: 'The catalog record states that applications are expected to open soon. The opening date and current availability have not been independently verified.',
    UPCOMING_CYCLE: 'The catalog record refers to a future application cycle. Current applications are not confirmed, and the record has not been independently verified.',
    CLOSED: 'The catalog record states that applications are closed. This has not been independently verified; check with the organizer for a later cycle.',
    EXPIRED: 'The recorded application deadline has passed. The current application window has not been independently verified.',
    UNVERIFIED: 'This page was retrieved from search. Its official status and opportunity facts have not been independently verified.',
    NOT_AN_OPPORTUNITY: 'This record is retained as a reference, is not an application opportunity, and has not been independently verified.',
  };
  return notes[availabilityStatus as ApplicationStatus]
    ?? 'This page was retrieved from search. Its official status and opportunity facts have not been independently verified.';
}

export function sourceLinkLabel(availabilityStatus: string): string {
  if (availabilityStatus === 'open' || availabilityStatus === 'closed') return 'Official source page';
  if ((APPLICATION_STATUSES as readonly string[]).includes(availabilityStatus)) return 'Application or source page';
  return 'Retrieved source page';
}