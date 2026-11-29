import { JASA_APPLICATION_STATUSES, type JasaApplicationStatus } from "./jasa-archive.ts";

export type OpportunityStatusFilter = {
  availabilityStatuses: JasaApplicationStatus[];
  eligibilityStatuses: string[];
};

export class OpportunityCatalogFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpportunityCatalogFilterError";
  }
}

export function parseOpportunityStatusFilter(status?: string, statuses?: string): OpportunityStatusFilter {
  const availabilityStatuses = new Set<JasaApplicationStatus>();
  const eligibilityStatuses = new Set<string>();
  const addAvailability = (value: string) => {
    const normalized = value.trim().toUpperCase();
    if (!(JASA_APPLICATION_STATUSES as readonly string[]).includes(normalized)) {
      throw new OpportunityCatalogFilterError(`Unsupported opportunity status: ${value.trim()}`);
    }
    availabilityStatuses.add(normalized as JasaApplicationStatus);
  };

  if (statuses?.trim()) {
    for (const value of statuses.split(",")) {
      if (!value.trim()) throw new OpportunityCatalogFilterError("statuses must be a comma-separated list without empty values.");
      addAvailability(value);
    }
  }

  if (status?.trim()) {
    const value = status.trim();
    const legacy = value.toLowerCase();
    if (legacy === "verified") eligibilityStatuses.add("verified");
    else if (legacy === "unverified") addAvailability("UNVERIFIED");
    else if (legacy === "open") addAvailability("OPEN_NOW");
    else if (legacy === "closed") addAvailability("CLOSED");
    else addAvailability(value);
  }

  return {
    availabilityStatuses: [...availabilityStatuses],
    eligibilityStatuses: [...eligibilityStatuses],
  };
}

const UNKNOWN_VALUE = /^(?:unknown|not specified|not extracted|not available|not confirmed|n\/?a|tbd|to be announced|не указан[аоы]?|неизвестн[аоы]?|жоқ|белгісіз|-)$/i;

type DetailEvidence = { field: string; value: string };

export function buildOpportunityDetails(evidence: DetailEvidence[]) {
  const values = new Map<string, string>();
  for (const item of evidence) {
    const value = item.value.trim();
    if (!values.has(item.field) && value && !UNKNOWN_VALUE.test(value)) values.set(item.field, value);
  }
  const value = (...fields: string[]): string | null => {
    for (const field of fields) {
      const found = values.get(field);
      if (found) return found;
    }
    return null;
  };

  return {
    summary: value("description"),
    category: value("category"),
    subcategory: value("subcategory"),
    recordType: value("opportunity_type"),
    targetAudience: value("target_audience"),
    location: value("location", "country"),
    format: value("format"),
    duration: value("duration"),
    eventStartDate: value("event_start_date"),
    eventEndDate: value("event_end_date"),
    applicationOpenDate: value("application_open_date"),
    publishedAt: value("jasa_published_at"),
    costText: value("tuition_cost"),
    fundingType: value("funding_type"),
    fundingDetails: value("funding_details"),
    benefitsAwards: value("benefits_awards"),
    eligibilityRequirements: value("eligibility_requirements"),
    eligibleGradesLevels: value("eligible_grades_levels"),
    eligibleCountries: value("eligible_countries"),
    kazakhstanEligible: value("kazakhstan_eligible"),
    languageRequirements: value("language_requirements"),
    requiredDocuments: value("required_documents"),
    applicationProcedure: value("application_procedure"),
    selectionCriteria: value("selection_criteria"),
  };
}
