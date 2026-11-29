import { createHash } from "node:crypto";

export const JASA_ARCHIVE_VERSION = "jasa-archive-v1";
export const JASA_CATALOG_URL = "https://www.jasa.dev/opportunities";
export const JASA_APPLICATION_STATUSES = [
  "OPEN_NOW",
  "ROLLING_ADMISSIONS",
  "OPENING_SOON",
  "UPCOMING_CYCLE",
  "CLOSED",
  "EXPIRED",
  "UNVERIFIED",
  "NOT_AN_OPPORTUNITY",
] as const;

export type JasaApplicationStatus = (typeof JASA_APPLICATION_STATUSES)[number];

export const JASA_ARCHIVE_FIELDS = [
  "id",
  "dedup_key",
  "original_title",
  "standardized_title",
  "description",
  "organizer",
  "country",
  "location",
  "category",
  "subcategory",
  "opportunity_type",
  "target_audience",
  "min_age",
  "max_age",
  "eligible_grades_levels",
  "eligible_countries",
  "kazakhstan_eligible",
  "application_open_date",
  "application_deadline",
  "event_start_date",
  "event_end_date",
  "duration",
  "format",
  "tuition_cost",
  "funding_type",
  "funding_details",
  "benefits_awards",
  "eligibility_requirements",
  "required_documents",
  "application_procedure",
  "selection_criteria",
  "language_requirements",
  "canonical_url",
  "official_website_url",
  "jasa_reference_url",
  "application_status",
  "dec_2026_may_2027_relevant",
  "dec_2026_may_2027_stage",
  "jasa_published_at",
  "last_verified_at",
  "verification_notes",
] as const;

export type JasaArchiveField = (typeof JASA_ARCHIVE_FIELDS)[number];

export type JasaArchiveRecord = {
  id: string;
  opportunityId: string;
  dedupKey: string;
  originalTitle: string;
  title: string;
  description: string;
  organizer: string;
  country: string | null;
  location: string | null;
  category: string;
  subcategory: string | null;
  archiveType: string;
  type: string;
  targetAudience: string | null;
  minAge: number | null;
  maxAge: number | null;
  eligibleGradesLevels: string | null;
  eligibleCountries: string | null;
  kazakhstanEligible: string | null;
  applicationOpenDate: string | null;
  deadlineDate: string | null;
  deadline: Date | null;
  eventStartDate: string | null;
  eventEndDate: string | null;
  duration: string | null;
  format: string | null;
  tuitionCost: string | null;
  fundingType: string | null;
  fundingDetails: string | null;
  benefitsAwards: string | null;
  eligibilityRequirements: string | null;
  requiredDocuments: string | null;
  applicationProcedure: string | null;
  selectionCriteria: string | null;
  languageRequirements: string | null;
  canonicalUrl: string | null;
  officialWebsiteUrl: string | null;
  referenceUrl: string | null;
  officialUrl: string;
  applicationUrl: string | null;
  status: JasaApplicationStatus;
  publishedAt: Date | null;
  verifiedAt: Date;
  contentHash: string;
  raw: Record<string, unknown>;
};

export class JasaArchiveValidationError extends Error {
  readonly recordId: string | null;

  constructor(message: string, recordId: string | null = null) {
    super(message);
    this.name = "JasaArchiveValidationError";
    this.recordId = recordId;
  }
}

function text(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const normalized = String(value).replace(/\s+/g, " ").trim();
  return normalized || null;
}

function integer(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  if (typeof value === "string" && !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 150 ? parsed : null;
}

function exactDate(value: unknown): Date | null {
  const raw = text(value);
  if (!raw) return null;
  const dotted = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(raw);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!dotted && !iso) return null;
  const year = Number(iso ? iso[1] : dotted![3]);
  const month = Number(iso ? iso[2] : dotted![2]);
  const day = Number(iso ? iso[3] : dotted![1]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
}

function exactTimestamp(value: unknown): Date | null {
  const raw = text(value);
  if (!raw || !/^\d{4}-\d{2}-\d{2}T/.test(raw)) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function normalizeArchiveUrl(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    url.hash = "";
    url.hostname = url.hostname.toLowerCase();
    for (const key of [...url.searchParams.keys()]) {
      if (/^utm_/i.test(key) || /^(gclid|fbclid)$/i.test(key)) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return null;
  }
}

function applicationUrlFor(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return /(^|\/)(apply|applications?)(\/|$)|^\/apply-to-[^/]+/.test(parsed.pathname.toLowerCase())
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

function normalizedIdentity(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

const CYRILLIC_FOLD: Record<string, string> = {
  а: "a", б: "b", в: "v", г: "g", д: "d", е: "e", ё: "e", ж: "zh", з: "z", и: "i", й: "i",
  к: "k", л: "l", м: "m", н: "n", о: "o", п: "p", р: "r", с: "s", т: "t", у: "u", ф: "f",
  х: "kh", ц: "ts", ч: "ch", ш: "sh", щ: "shch", ъ: "", ы: "y", ь: "", э: "e", ю: "yu", я: "ya",
  ә: "a", ғ: "g", қ: "q", ң: "n", ө: "o", ұ: "u", ү: "u", һ: "h", і: "i",
};

function foldScript(value: string): string {
  return value.replace(/[а-яёәғқңөұүһі]/giu, (letter) => CYRILLIC_FOLD[letter.toLowerCase()] ?? letter);
}

export function jasaCycle(value: string): string {
  return [...new Set(value.match(/\b(?:19|20)\d{2}\b/g) ?? [])].sort().join(",");
}

export function normalizeJasaOrganizer(value: string): string {
  const normalized = normalizedIdentity(value);
  if (/^(?:unknown|unknown organizer|not specified|not extracted|не указан|неизвестен|не извлеч[её]н(?: из .+)?|организатор неизвестен|организатор не извлеч[её]н|организатор через .+|.* организатор не извлеч[её]н)$/.test(normalized)) {
    return "";
  }
  return foldScript(normalized);
}

export function normalizeJasaTitle(value: string): string {
  return foldScript(normalizedIdentity(value));
}

function specificOrganizerWebsite(value: string | null): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.pathname !== "/" || [...url.searchParams.keys()].length > 0;
  } catch {
    return false;
  }
}

export function jasaIdentityMatches(
  record: JasaArchiveRecord,
  opportunity: { title: string; officialUrl: string; organizerName: string; organizerWebsite?: string | null; deadline?: Date | null },
): boolean {
  const archiveCycle = jasaCycle(`${record.title} ${record.dedupKey}`)
    || jasaCycle(record.deadlineDate ?? record.eventStartDate ?? "");
  const existingCycle = jasaCycle(opportunity.title)
    || jasaCycle(opportunity.deadline?.toISOString().slice(0, 10) ?? "");
  if (archiveCycle && existingCycle && archiveCycle !== existingCycle) return false;
  const sameTitle = normalizeJasaTitle(record.title) === normalizeJasaTitle(opportunity.title);
  const sameCanonicalUrl = record.canonicalUrl !== null && record.canonicalUrl === opportunity.officialUrl;
  const archiveOrganizer = normalizeJasaOrganizer(record.organizer);
  const existingOrganizer = normalizeJasaOrganizer(opportunity.organizerName);
  const sameOrganizer = Boolean(archiveOrganizer && existingOrganizer && archiveOrganizer === existingOrganizer);
  const existingOrganizerWebsite = normalizeArchiveUrl(opportunity.organizerWebsite);
  const sameOrganizerWebsite = specificOrganizerWebsite(record.officialWebsiteUrl)
    && record.officialWebsiteUrl === existingOrganizerWebsite;
  return (sameTitle && (sameOrganizer || sameCanonicalUrl || sameOrganizerWebsite))
    || (sameCanonicalUrl && (sameOrganizer || sameOrganizerWebsite));
}

function archiveType(category: string, sourceType: string, subcategory: string | null): string {
  const label = `${sourceType} ${subcategory ?? ""}`.toLowerCase();
  if (sourceType === "job_or_volunteering") return category === "Jobs & Team Recruitment" ? "job" : "volunteering";
  if (sourceType === "resource_or_community" || sourceType === "educational_resources_communities") {
    return /community|сообществ|сеть|network|club|клуб/i.test(label) ? "community" : "educational_resource";
  }
  if (sourceType === "jobs_team_recruitment") return /internship|стажировк/i.test(label) ? "internship" : "job";
  if (sourceType === "startup_program" || sourceType === "hackathons_startup_programs") {
    if (/hackathon|хакатон|jam/i.test(label)) return "hackathon";
    return "entrepreneurship_program";
  }
  if (sourceType === "research_internships") {
    if (/fellowship/i.test(label)) return "fellowship";
    if (/internship|стажировк/i.test(label)) return "internship";
    return "research_program";
  }
  if (sourceType === "summer_schools_educational_programs") {
    if (/winter|зимн/i.test(label)) return "winter_school";
    if (/fellowship/i.test(label)) return "fellowship";
    if (/internship|стажировк/i.test(label)) return "internship";
    return "summer_school";
  }
  if (sourceType === "olympiads_competitions") return /olympiad|олимпиад/i.test(label) ? "olympiad" : "competition";
  if (sourceType === "scholarships_grants") return /scholarship|стипенд/i.test(label) ? "scholarship" : "grant";
  if (sourceType === "mentorship_program") return "mentorship";
  if (sourceType === "exchange_scholarship") return "scholarship";
  if (sourceType === "entrepreneurial_fellowship") return "fellowship";
  if (sourceType === "volunteering_leadership") return "volunteering";
  if (sourceType === "summer_research" || sourceType === "research") return "research_program";
  if (sourceType === "internship") return "internship";
  if (sourceType === "summer_school") return "summer_school";
  if (sourceType === "summer_program") return "summer_program";
  if (sourceType === "winter_school") return "winter_school";
  if (sourceType === "precollege_program") return "precollege_program";
  if (sourceType === "competition") return "competition";
  return "other";
}

export function eligibleCountryList(value: string | null): string[] {
  if (!value) return [];
  if (/^(global|worldwide)\b/i.test(value)) return ["Global"];
  if (/^kazakhstan\b/i.test(value)) return ["Kazakhstan"];
  return [];
}

function stableHash(raw: Record<string, unknown>): string {
  const ordered = Object.fromEntries(Object.keys(raw).sort().map((key) => [key, raw[key]]));
  return createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
}

export function normalizeJasaArchiveRecord(
  input: unknown,
  fallbackVerifiedAt: Date = new Date(),
): JasaArchiveRecord {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new JasaArchiveValidationError("Record must be an object.");
  }
  const raw = input as Record<string, unknown>;
  const id = text(raw.id);
  if (!id || !/^jasa-[a-z0-9][a-z0-9-]{0,180}$/i.test(id)) {
    throw new JasaArchiveValidationError("Record must have a stable jasa-* id.", id);
  }
  const originalTitle = text(raw.original_title);
  const title = text(raw.standardized_title) ?? originalTitle;
  if (!title) throw new JasaArchiveValidationError("Record must have a title.", id);
  const dedupKey = text(raw.dedup_key);
  if (!dedupKey) throw new JasaArchiveValidationError("Record must have a dedup_key.", id);
  const status = text(raw.application_status)?.toUpperCase();
  if (!status || !(JASA_APPLICATION_STATUSES as readonly string[]).includes(status)) {
    throw new JasaArchiveValidationError("Record has an unsupported application_status.", id);
  }
  const category = text(raw.category) ?? "Uncategorized";
  const archiveTypeValue = text(raw.opportunity_type) ?? "other";
  const subcategory = text(raw.subcategory);
  const canonicalUrl = normalizeArchiveUrl(raw.canonical_url);
  const officialWebsiteUrl = normalizeArchiveUrl(raw.official_website_url);
  const referenceUrl = normalizeArchiveUrl(raw.jasa_reference_url);
  const officialUrl = canonicalUrl ?? officialWebsiteUrl ?? referenceUrl ?? JASA_CATALOG_URL;
  const deadlineDate = text(raw.application_deadline);
  const deadlineDay = deadlineDate ? exactDate(deadlineDate) : null;
  if (deadlineDate && (!/^\d{4}-\d{2}-\d{2}$/.test(deadlineDate) || !deadlineDay)) {
    throw new JasaArchiveValidationError("application_deadline must be a valid YYYY-MM-DD date.", id);
  }
  const deadline = deadlineDay
    ? new Date(`${deadlineDay.getUTCFullYear()}-${String(deadlineDay.getUTCMonth() + 1).padStart(2, "0")}-${String(deadlineDay.getUTCDate()).padStart(2, "0")}T23:59:59+05:00`)
    : null;
  const publishedAt = exactDate(raw.jasa_published_at);
  const verifiedAt = exactTimestamp(raw.last_verified_at) ?? fallbackVerifiedAt;
  const tuitionCost = text(raw.tuition_cost);
  const cost = tuitionCost && /^(\d+(?:[.,]\d+)?)\s*(USD|EUR|KZT|₸|\$|€)?$/i.exec(tuitionCost);
  const costAmount = cost ? Number(cost[1].replace(",", ".")) : null;
  const currency = cost?.[2]?.toUpperCase();
  const costCurrency = currency === "$" ? "USD" : currency === "€" ? "EUR" : currency === "₸" ? "KZT" : currency ?? null;
  const isFree = tuitionCost ? /^(free|no cost|бесплатн\w*)$/i.test(tuitionCost) : null;

  return {
    id,
    opportunityId: `jasa:${id}`,
    dedupKey,
    originalTitle: originalTitle ?? title,
    title,
    description: text(raw.description) ?? "",
    organizer: text(raw.organizer) ?? "",
    country: text(raw.country),
    location: text(raw.location),
    category,
    subcategory,
    archiveType: archiveTypeValue,
    type: archiveType(category, archiveTypeValue, subcategory),
    targetAudience: text(raw.target_audience),
    minAge: integer(raw.min_age),
    maxAge: integer(raw.max_age),
    eligibleGradesLevels: text(raw.eligible_grades_levels),
    eligibleCountries: text(raw.eligible_countries),
    kazakhstanEligible: text(raw.kazakhstan_eligible),
    applicationOpenDate: text(raw.application_open_date),
    deadlineDate,
    deadline,
    eventStartDate: text(raw.event_start_date),
    eventEndDate: text(raw.event_end_date),
    duration: text(raw.duration),
    format: text(raw.format),
    tuitionCost,
    fundingType: text(raw.funding_type),
    fundingDetails: text(raw.funding_details),
    benefitsAwards: text(raw.benefits_awards),
    eligibilityRequirements: text(raw.eligibility_requirements),
    requiredDocuments: text(raw.required_documents),
    applicationProcedure: text(raw.application_procedure),
    selectionCriteria: text(raw.selection_criteria),
    languageRequirements: text(raw.language_requirements),
    canonicalUrl,
    officialWebsiteUrl,
    referenceUrl,
    officialUrl,
    applicationUrl: applicationUrlFor(canonicalUrl ?? officialWebsiteUrl),
    status: status as JasaApplicationStatus,
    publishedAt,
    verifiedAt,
    contentHash: stableHash(raw),
    raw,
  };
}

export function prepareJasaArchive(input: unknown): { records: JasaArchiveRecord[]; rejected: { id: string | null; reason: string }[] } {
  if (!Array.isArray(input)) throw new JasaArchiveValidationError("JASA archive must be a JSON array.");
  const records: JasaArchiveRecord[] = [];
  const rejected: { id: string | null; reason: string }[] = [];
  const ids = new Set<string>();
  const dedupKeys = new Set<string>();
  for (const item of input) {
    try {
      const record = normalizeJasaArchiveRecord(item);
      if (ids.has(record.id) || dedupKeys.has(record.dedupKey)) {
        throw new JasaArchiveValidationError("Duplicate stable id or dedup_key.", record.id);
      }
      ids.add(record.id);
      dedupKeys.add(record.dedupKey);
      records.push(record);
    } catch (error) {
      rejected.push({
        id: error instanceof JasaArchiveValidationError ? error.recordId : null,
        reason: error instanceof Error ? error.message : "Invalid archive record.",
      });
    }
  }
  return { records, rejected };
}

export function jasaRecordIsActive(record: JasaArchiveRecord, now: Date = new Date()): boolean {
  return record.status === "OPEN_NOW"
    || record.status === "ROLLING_ADMISSIONS"
    || record.status === "OPENING_SOON";
}

export function jasaRecordIsExpired(record: JasaArchiveRecord, now: Date = new Date()): boolean {
  return record.status === "EXPIRED"
    || (jasaRecordIsActive(record, now) && record.deadline !== null && record.deadline.getTime() < now.getTime());
}

export function jasaRecordIsCatalogVisible(record: JasaArchiveRecord, now: Date = new Date()): boolean {
  return !jasaRecordIsExpired(record, now);
}

export function jasaArchiveText(record: JasaArchiveRecord): string {
  return JASA_ARCHIVE_FIELDS
    .map((field) => ({ field, value: record.raw[field] }))
    .filter(({ value }) => value !== null && value !== undefined && value !== "")
    .map(({ field, value }) => `${field}: ${String(value)}`)
    .join("\n");
}

export function jasaEvidenceValues(record: JasaArchiveRecord): { field: JasaArchiveField; value: string }[] {
  return JASA_ARCHIVE_FIELDS
    .map((field) => ({ field, value: record.raw[field] }))
    .filter(({ value }) => value !== null && value !== undefined && value !== "")
    .map(({ field, value }) => ({ field, value: String(value) }));
}
