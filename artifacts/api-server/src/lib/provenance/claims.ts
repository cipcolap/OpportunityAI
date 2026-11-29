import { canonicalizeSourceUrl } from "../research-source.ts";

export const CLAIM_EXTRACTOR_VERSION = "deterministic-extract-2";

export type ClaimStatus = "stated" | "derived" | "ambiguous" | "rejected";
export type ExtractionMethod = "structured_data" | "deterministic_rule" | "model_assisted" | "manual";

export type ClaimLocator = {
  heading?: string | null;
  paragraph?: number | null;
  charStart?: number | null;
  charEnd?: number | null;
  selector?: string | null;
};

export type RejectionReason =
  | "schema_invalid"
  | "unsupported_fact_key"
  | "quote_not_verbatim"
  | "value_not_in_quote"
  | "locator_invalid"
  | "normalization_untraceable"
  | "unsupported_inference"
  | "out_of_cycle";

export type NormalizationRule =
  | "iso-date-v1"
  | "collapse-whitespace-v1"
  | "canonical-url-v1"
  | "explicit-boolean-v1"
  | "decimal-amount-v1"
  | "iso-currency-v1"
  | "integer-v1"
  | "lowercase-list-v1"
  | "location-mode-v1";

export type ClaimCandidate = {
  factKey: string;
  originalValue: string;
  normalizedValue?: string | null;
  valueText?: string | null;
  valueJson?: unknown;
  unit?: string | null;
  currency?: string | null;
  quote?: string | null;
  locator?: ClaimLocator | null;
  claimStatus?: "stated" | "derived" | "ambiguous";
  confidence?: number;
  extractionMethod: ExtractionMethod;
  extractorVersion: string;
  extractionModel?: string | null;
  normalizationRule?: NormalizationRule | null;
  observedAt: Date;
  extractedAt: Date;
  lastConfirmedAt?: Date;
};

export type ValidatedClaim = ClaimCandidate & {
  claimStatus: "stated" | "derived" | "ambiguous";
  normalizedValue: string | null;
  confidence: number;
  normalizationRule: NormalizationRule | null;
};

export type RejectedClaim = Omit<ClaimCandidate, "claimStatus"> & {
  claimStatus: "rejected";
  rejectionReason: RejectionReason;
};

export type ClaimValidation =
  | { status: "accepted"; claim: ValidatedClaim }
  | { status: "ambiguous"; reason: RejectionReason; claim: ValidatedClaim }
  | { status: "rejected"; reason: RejectionReason; claim: RejectedClaim };

export const FACT_KEYS = new Set([
  "description",
  "deadline",
  "application.url",
  "official.url",
  "cost.is_free",
  "cost.amount_total",
  "cost.amount_per_year",
  "cost.amount_per_month",
  "cost.currency",
  "eligibility.age_min",
  "eligibility.age_max",
  "eligibility.countries",
  "eligibility.fields",
  "eligibility.languages",
  "eligibility.education",
  "location.countries",
  "location.city",
  "location.mode",
  "organizer.name",
  "organizer.website",
]);

export function isFactKey(value: string): boolean {
  return FACT_KEYS.has(value) || /^requirements\.[a-z0-9][a-z0-9-]{0,63}$/.test(value);
}

const CURRENT_FACT_KEYS = /^(?:deadline|cost\.|availability\.|application\.url)/;

/**
 * The single definition of which facts expire with the program cycle. Validation
 * and authority both read this; a second list anywhere else would be free to
 * drift away from the rule it gates.
 */
export function isCurrentFactKey(factKey: string): boolean {
  return CURRENT_FACT_KEYS.test(factKey);
}

const DEFAULT_NORMALIZATION: Record<string, NormalizationRule> = {
  description: "collapse-whitespace-v1",
  deadline: "iso-date-v1",
  "application.url": "canonical-url-v1",
  "official.url": "canonical-url-v1",
  "organizer.website": "canonical-url-v1",
  "cost.is_free": "explicit-boolean-v1",
  "cost.amount_total": "decimal-amount-v1",
  "cost.amount_per_year": "decimal-amount-v1",
  "cost.amount_per_month": "decimal-amount-v1",
  "cost.currency": "iso-currency-v1",
  "eligibility.age_min": "integer-v1",
  "eligibility.age_max": "integer-v1",
  "eligibility.countries": "lowercase-list-v1",
  "eligibility.fields": "lowercase-list-v1",
  "eligibility.languages": "lowercase-list-v1",
  "eligibility.education": "collapse-whitespace-v1",
  "location.countries": "lowercase-list-v1",
  "location.city": "collapse-whitespace-v1",
  "location.mode": "location-mode-v1",
  "organizer.name": "collapse-whitespace-v1",
};

const MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4,
  may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8, september: 9,
  sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};

function validDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function normalizeIsoDate(value: string): string | null {
  const trimmed = value.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (iso) return validDate(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const dayMonthYear = /^(\d{1,2})(?:st|nd|rd|th)?(?:\s+of)?\s+([A-Za-z]+)\.?,?\s+(\d{4})$/.exec(trimmed);
  if (dayMonthYear) {
    const month = MONTHS[dayMonthYear[2].toLowerCase()];
    if (month) return validDate(Number(dayMonthYear[3]), month, Number(dayMonthYear[1]));
  }

  const monthDayYear = /^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/.exec(trimmed);
  if (monthDayYear) {
    const month = MONTHS[monthDayYear[1].toLowerCase()];
    if (month) return validDate(Number(monthDayYear[3]), month, Number(monthDayYear[2]));
  }

  const slash = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(trimmed);
  if (slash) return validDate(Number(slash[1]), Number(slash[2]), Number(slash[3]));
  return null;
}

function normalizeDecimal(value: string): string | null {
  let cleaned = value.trim().replace(/\s/g, "").replace(/[^\d.,-]/g, "");
  if (!cleaned || !/\d/.test(cleaned)) return null;
  const lastComma = cleaned.lastIndexOf(",");
  const lastDot = cleaned.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    if (lastComma > lastDot) {
      cleaned = cleaned.replace(/\./g, "").replace(",", ".");
    } else {
      cleaned = cleaned.replace(/,/g, "");
    }
  } else if (lastComma >= 0) {
    const decimals = cleaned.length - lastComma - 1;
    cleaned = decimals === 3 && !/^0,/.test(cleaned)
      ? cleaned.replace(/,/g, "")
      : cleaned.replace(",", ".");
  } else if (lastDot >= 0) {
    const decimals = cleaned.length - lastDot - 1;
    if (decimals === 3 && cleaned.indexOf(".") === lastDot) {
      cleaned = cleaned.replace(".", "");
    }
  }
  const amount = Number(cleaned);
  if (!Number.isFinite(amount) || amount < 0) return null;
  return amount.toFixed(2);
}

export function normalizeCurrency(value: string): string | null {
  const trimmed = value.trim();
  const symbols: Record<string, string> = { "€": "EUR", "$": "USD", "£": "GBP", "¥": "JPY" };
  if (symbols[trimmed]) return symbols[trimmed];
  const code = trimmed.toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

function normalizeBoolean(value: string): string | null {
  const lower = value.trim().toLowerCase();
  if (/^(?:true|yes|free|no fee|free of charge)$/.test(lower)) return "true";
  if (/^(?:false|no|not free)$/.test(lower)) return "false";
  return null;
}

function normalizeList(value: string): string | null {
  const items = value
    .split(/\s*(?:,|;|\band\b)\s*/i)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return items.length ? [...new Set(items)].sort().join(",") : null;
}

function normalizeMode(value: string): string | null {
  const lower = value.trim().toLowerCase();
  if (/on[- ]?site|in[- ]?person|on campus/.test(lower)) return "on_site";
  if (/remote|online|virtual/.test(lower)) return "remote";
  if (/hybrid/.test(lower)) return "hybrid";
  return null;
}

export function normalizeByRule(
  rule: NormalizationRule,
  originalValue: string,
): string | null {
  switch (rule) {
    case "iso-date-v1":
      return normalizeIsoDate(originalValue);
    case "collapse-whitespace-v1":
      return originalValue.replace(/\s+/g, " ").trim() || null;
    case "canonical-url-v1":
      try {
        return canonicalizeSourceUrl(originalValue);
      } catch {
        return null;
      }
    case "explicit-boolean-v1":
      return normalizeBoolean(originalValue);
    case "decimal-amount-v1":
      return normalizeDecimal(originalValue);
    case "iso-currency-v1":
      return normalizeCurrency(originalValue);
    case "integer-v1": {
      const digits = originalValue.trim().replace(/[^\d]/g, "");
      return digits ? String(Number(digits)) : null;
    }
    case "lowercase-list-v1":
      return normalizeList(originalValue);
    case "location-mode-v1":
      return normalizeMode(originalValue);
    default:
      return null;
  }
}

function defaultRule(factKey: string): NormalizationRule | null {
  return DEFAULT_NORMALIZATION[factKey] ?? (factKey.startsWith("requirements.") ? "collapse-whitespace-v1" : null);
}

function selectorValue(structuredData: unknown, selector: string): { found: boolean; value: unknown } {
  if (!selector.startsWith("jsonld:")) return { found: false, value: null };
  const path = selector.slice("jsonld:".length);
  if (!path) return { found: false, value: null };
  const parts: Array<string | number> = [];
  for (const segment of path.replace(/\[(\d+)\]/g, ".$1").split(".")) {
    if (!segment) continue;
    parts.push(/^\d+$/.test(segment) ? Number(segment) : segment);
  }
  let current: unknown = structuredData;
  for (const part of parts) {
    if (current == null) return { found: false, value: null };
    if (typeof part === "number") {
      if (!Array.isArray(current)) return { found: false, value: null };
      current = current[part];
    } else {
      if (typeof current !== "object") return { found: false, value: null };
      current = (current as Record<string, unknown>)[part];
    }
  }
  return { found: current !== undefined, value: current };
}

function locatorValid(
  locator: ClaimLocator | null | undefined,
  documentText: string,
  quote: string | null,
  structuredData: unknown,
): { ok: boolean; structuredValue?: { found: boolean; value: unknown } } {
  if (!locator) return { ok: false };
  if (locator.selector?.startsWith("jsonld:")) {
    const structured = selectorValue(structuredData, locator.selector);
    return { ok: structured.found, structuredValue: structured };
  }
  if (
    typeof locator.charStart === "number"
    && typeof locator.charEnd === "number"
    && Number.isInteger(locator.charStart)
    && Number.isInteger(locator.charEnd)
    && locator.charStart >= 0
    && locator.charEnd > locator.charStart
    && locator.charEnd <= documentText.length
  ) {
    if (!quote) return { ok: true };
    const span = documentText.slice(locator.charStart, locator.charEnd);
    return { ok: normalizeWhitespace(span).includes(normalizeWhitespace(quote)) };
  }
  return { ok: false };
}

export function normalizeWhitespace(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim();
}

function rejected(candidate: ClaimCandidate, reason: RejectionReason): ClaimValidation {
  return {
    status: "rejected",
    reason,
    claim: { ...candidate, claimStatus: "rejected", rejectionReason: reason },
  };
}

/**
 * The deterministic contract from PHASE_2_4 section 4.7. This runs before any
 * claim is persisted; model-assisted candidates would use the same function.
 */
export function validateClaimCandidate(
  candidate: ClaimCandidate,
  context: {
    documentText: string;
    structuredData?: unknown;
    currentCycle?: boolean | "undated" | "unknown";
  },
): ClaimValidation {
  if (
    !candidate.factKey
    || !candidate.originalValue?.trim()
    || !candidate.extractorVersion?.trim()
    || !["structured_data", "deterministic_rule", "model_assisted", "manual"].includes(candidate.extractionMethod)
    || (candidate.confidence != null && (candidate.confidence < 0 || candidate.confidence > 1))
  ) {
    return rejected(candidate, "schema_invalid");
  }
  if (!isFactKey(candidate.factKey)) return rejected(candidate, "unsupported_fact_key");

  const quote = candidate.quote?.trim() ? candidate.quote : null;
  if (quote && normalizeWhitespace(quote).length > 2_000) {
    return rejected(candidate, "schema_invalid");
  }

  let structuredValue: { found: boolean; value: unknown } | undefined;
  if (quote) {
    if (!normalizeWhitespace(context.documentText).includes(normalizeWhitespace(quote))) {
      return rejected(candidate, "quote_not_verbatim");
    }
    if (!normalizeWhitespace(quote).includes(normalizeWhitespace(candidate.originalValue))) {
      return rejected(candidate, "value_not_in_quote");
    }
  }

  const locator = locatorValid(candidate.locator, context.documentText, quote, context.structuredData);
  if (!locator.ok) return rejected(candidate, "locator_invalid");
  structuredValue = locator.structuredValue;

  if (!quote && candidate.extractionMethod !== "structured_data") {
    return rejected(candidate, "quote_not_verbatim");
  }
  if (!quote && !structuredValue?.found) {
    return rejected(candidate, "locator_invalid");
  }
  if (!quote && structuredValue?.found) {
    const resolved = typeof structuredValue.value === "object"
      ? JSON.stringify(structuredValue.value)
      : String(structuredValue.value);
    if (!normalizeWhitespace(resolved).includes(normalizeWhitespace(candidate.originalValue))) {
      return rejected(candidate, "value_not_in_quote");
    }
  }

  const rule = candidate.normalizationRule ?? defaultRule(candidate.factKey);
  if (!rule) return rejected(candidate, "normalization_untraceable");

  if (candidate.claimStatus === "ambiguous") {
    if (candidate.normalizedValue != null) return rejected(candidate, "normalization_untraceable");
  } else {
    if (!candidate.normalizedValue) return rejected(candidate, "normalization_untraceable");
    const reproduced = normalizeByRule(rule, candidate.originalValue);
    if (reproduced !== candidate.normalizedValue) {
      return rejected(candidate, "normalization_untraceable");
    }
    if (candidate.claimStatus === "derived" && !["iso-date-v1", "collapse-whitespace-v1", "canonical-url-v1"].includes(rule)) {
      return rejected(candidate, "unsupported_inference");
    }
  }

  const claim: ValidatedClaim = {
    ...candidate,
    quote,
    locator: candidate.locator ?? null,
    claimStatus: candidate.claimStatus ?? "stated",
    normalizedValue: candidate.claimStatus === "ambiguous" ? null : (candidate.normalizedValue ?? null),
    confidence: candidate.confidence ?? (candidate.extractionMethod === "structured_data" ? 0.9 : 0.7),
    normalizationRule: rule,
    lastConfirmedAt: candidate.lastConfirmedAt ?? candidate.extractedAt,
  };

  const cycleSensitive = isCurrentFactKey(candidate.factKey);
  if (
    cycleSensitive
    && claim.claimStatus !== "ambiguous"
    && context.currentCycle != null
    && context.currentCycle !== true
    && context.currentCycle !== "undated"
  ) {
    return {
      status: "ambiguous",
      reason: "out_of_cycle",
      claim: { ...claim, claimStatus: "ambiguous", normalizedValue: null },
    };
  }

  return { status: "accepted", claim };
}

export type ExtractedSentence = { text: string; start: number; end: number; index: number };

/**
 * A period is a sentence end only when it is not doing a second job. A month
 * abbreviation ("accepted Nov. 1st, 2026 - Jan. 15th, 2027"), an honorific
 * ("Dr. Marcin Golczak") and an initialism ("U.S. citizens") all sit inside one
 * statement, and cutting the statement at the abbreviation is what made the date
 * below it unreadable to every rule that works sentence by sentence.
 */
const ABBREVIATIONS_BEFORE_A_DIGIT = new Set([
  "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sept", "sep", "oct", "nov", "dec",
]);
const ABBREVIATIONS_BEFORE_A_CAPITAL = new Set([
  "dr", "mr", "mrs", "ms", "prof", "rev", "hon", "st", "jr", "sr", "inc", "ltd", "vs", "no",
]);

function isAbbreviationPeriod(text: string, runStart: number, runEnd: number): boolean {
  const token = /([A-Za-z]+)$/.exec(text.slice(Math.max(0, runStart - 12), runStart))?.[1]?.toLowerCase();
  if (!token) return false;
  const next = /^\s*(\S)/.exec(text.slice(runEnd))?.[1];
  if (!next) return false;
  if (/\d/.test(next)) return ABBREVIATIONS_BEFORE_A_DIGIT.has(token);
  if (token.length === 1) return /[A-Za-z]/.test(next);
  return /[A-Z]/.test(next) && ABBREVIATIONS_BEFORE_A_CAPITAL.has(token);
}

function splitSentences(text: string): ExtractedSentence[] {
  const sentences: ExtractedSentence[] = [];
  const push = (rawStart: number, rawEnd: number) => {
    let start = rawStart;
    let end = rawEnd;
    while (start < end && /\s/.test(text[start])) start += 1;
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    if (end > start) {
      sentences.push({ text: text.slice(start, end), start, end, index: sentences.length });
    }
  };

  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    // The reader writes one block per line, so a line break ends a statement even
    // when the page left off its punctuation; a quote then covers one statement
    // instead of running down the list.
    if (character === "\n") {
      push(start, index);
      start = index + 1;
      continue;
    }
    if (character !== "." && character !== "!" && character !== "?") continue;
    let end = index + 1;
    while (end < text.length && /[.!?]/.test(text[end])) end += 1;
    // A boundary needs whitespace or end-of-text after the punctuation so that
    // decimals such as "5.000" and abbreviations do not cut a statement apart.
    if (end < text.length && !/\s/.test(text[end])) {
      index = end - 1;
      continue;
    }
    if (text.slice(index, end) === "." && isAbbreviationPeriod(text, index, end)) {
      index = end - 1;
      continue;
    }
    push(start, end);
    start = end;
    index = end - 1;
  }
  push(start, text.length);
  return sentences;
}

function sentenceLocator(sentence: ExtractedSentence, selector = "text_span"): ClaimLocator {
  return {
    paragraph: sentence.index,
    charStart: sentence.start,
    charEnd: sentence.end,
    selector,
  };
}

function claimForSentence(
  factKey: string,
  originalValue: string,
  sentence: ExtractedSentence,
  options: {
    normalizedValue: string | null;
    status: "stated" | "derived" | "ambiguous";
    rule?: NormalizationRule;
    valueJson?: unknown;
    currency?: string | null;
    unit?: string | null;
  },
  base: { observedAt: Date; extractorVersion: string },
): ClaimCandidate {
  return {
    factKey,
    originalValue,
    normalizedValue: options.normalizedValue,
    valueText: originalValue,
    valueJson: options.valueJson,
    currency: options.currency ?? null,
    unit: options.unit ?? null,
    quote: sentence.text,
    locator: sentenceLocator(sentence),
    claimStatus: options.status,
    confidence: 0.7,
    extractionMethod: "deterministic_rule",
    extractorVersion: base.extractorVersion,
    normalizationRule: options.rule,
    observedAt: base.observedAt,
    extractedAt: base.observedAt,
    lastConfirmedAt: base.observedAt,
  };
}

/**
 * The shapes a page writes a date in. A month may be abbreviated and keep its
 * period, and a day may carry its ordinal: `Jan. 15th, 2027` is the same instant
 * as `January 15, 2027`, and a rule that cannot read the first one reads no
 * deadline at all.
 */
const DATE_PATTERN = [
  "[A-Za-z]{3,9}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?,?\\s+\\d{4}",
  "\\d{1,2}(?:st|nd|rd|th)?(?:\\s+of)?\\s+[A-Za-z]{3,9}\\.?,?\\s+\\d{4}",
  "\\d{4}-\\d{2}-\\d{2}",
  "\\d{4}/\\d{1,2}/\\d{1,2}",
  "(?:spring|summer|fall|autumn|winter)\\s+\\d{4}",
].join("|");

/**
 * The four roles a date can play on a program page. Which one applies is decided
 * by the words that introduce the date, and only `application_deadline` has a
 * fact key: an opening day, a programme start or a programme end stays in the
 * page's own prose and source evidence and is never filed as a deadline.
 */
type DateRole = "application_deadline" | "application_opening" | "programme_start" | "programme_end" | "other";

/** A sentence about applying, which is the only context a deadline belongs to. */
const APPLICATION_CONTEXT = /\b(?:applications?|apply|applying|admissions?|applicants?|candidates?|submissions?|deadlines?|eligib\w+)\b/i;
const DEADLINE_TRIGGER = new RegExp(
  `\\b(?:${[
    "deadlines?",
    "closing\\s+date",
    "final\\s+date",
    "last\\s+date",
    "clos(?:e|es|ed)",
    "due",
    "apply\\s+by",
    "applying\\s+by",
    "open\\s+until",
    "accepted\\s+until",
    "accepted\\s+through",
    "(?:submit\\w*|send\\w*|receiv\\w*|mail\\w*)[^.]{0,40}\\bby",
  ].join("|")})`,
  "i",
);
const PROGRAMME_END_TRIGGER = /\b(?:ends?|ended|ending|concludes?|concluded|finishes?|finished|completes?|completed)\b/i;
const PROGRAMME_START_TRIGGER = /\b(?:starts?|started|starting|begins?|began|beginning|commences?|commenced|launch(?:es|ed)?)\b/i;
const OPENING_TRIGGER = /\b(?:opens?|opened|opening|available|accepting|from)\b/i;
const RANGE_TAIL = /^\s*(?:[-–—~]|to|through|thru|until)\s*$/i;

function roleOfDateWindow(window: string): DateRole {
  const tail = window.slice(-120);
  if (DEADLINE_TRIGGER.test(tail)) return "application_deadline";
  if (PROGRAMME_END_TRIGGER.test(tail)) return "programme_end";
  if (PROGRAMME_START_TRIGGER.test(tail)) return "programme_start";
  if (OPENING_TRIGGER.test(tail)) return "application_opening";
  return "other";
}

function datesIn(text: string): Array<{ value: string; index: number }> {
  const scan = new RegExp(`(${DATE_PATTERN})`, "gi");
  const found: Array<{ value: string; index: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = scan.exec(text)) !== null) {
    found.push({ value: match[1], index: match.index });
    if (scan.lastIndex === match.index) scan.lastIndex += 1;
  }
  return found;
}

/**
 * Money a page states is not automatically money a participant pays. A cost
 * fact is read only from a sentence that names a fee, tuition, charge or price,
 * and any funding word in that sentence vetoes it: a stipend, allowance or award
 * is money moving to the participant, and this schema has no funding amount, so
 * the number stays unknown instead of being filed as a cost. The sentence itself
 * stays in the source evidence.
 */
const COST_TRIGGER = /\b(?:application\s+fee|participation\s+fee|program(?:me)?\s+fee|registration\s+fee|admission\s+fee|tuition|fees?|costs?|charges?|price)\b/i;
const COST_AMOUNT = /(?:(€|\$|£|EUR|USD|GBP)\s*(\d+(?:[.,]\d+)*)|(\d+(?:[.,]\d+)*)\s*(€|\$|£|EUR|USD|GBP))/i;
const FUNDING_CONTEXT = /\b(?:stipends?|scholarships?|fellowships?|awards?|grants?|fund(?:s|ed|ing)?|allowances?|salary|wages?|paid|pay|payment|compensat\w*|reimburse\w*|waive\w*|receive[sd]?)\b/i;
const FREE_PATTERN = /\b(?:free of charge|no (?:application|participation|program(?:me)?)?\s*fee|free to apply|participation is free)\b/i;

/**
 * Who a page says a program is for. The trigger is the page's own framing and the
 * value is the words that answer it, stopping at the first delimiter — so in
 * "rising juniors and seniors who major in biomedical sciences, including but not
 * limited to chemistry, biology, …" the education read is the audience the page
 * names and the field read is the term before its illustrative list, which the
 * page itself marks as open-ended.
 */
const ELIGIBILITY_TARGET = /\b(?:dedicated|intended|designed|targeted|aimed|open|available|reserved)\s+(?:to|for)\s+([A-Za-z0-9'’,& -]+?)(?=\s+(?:who|that|which|including|to\s+apply)|[,.]|\s*$)/i;
const FIELD_OF_STUDY = /\b(?:major(?:s|ing)?|studying|field(?:s)?\s+of\s+(?:study|research))\s+(?:in|of)?\s+([A-Za-z0-9'’,& -]+?)(?=\s+(?:including|and\s+other|who|that)|[,.;]|\s*$)/i;
const EDUCATION_LEVEL_HEAD = /^(?:rising\s+|first[- ]year\s+|second[- ]year\s+|third[- ]year\s+|final[- ]year\s+|undergraduate\w*|graduate\w*|bachelor\w*|master\w*|doctoral|phd|post-?doc\w*|high\s+school|college\s+students?|university\s+students?|freshmen?|sophomores?|juniors?|seniors?)\b/i;

/**
 * Requirements are listed one item to a line, so the line is the unit a
 * requirement is quoted from. Each rule also needs a requirement verb or list
 * frame in the same line: a topic that merely mentions a transcript is not a
 * stated requirement.
 */
const REQUIREMENT_CONTEXT = /\b(?:must|need\w*|required|requires?|requirement\w*|provide|submit\w*|send|attach\w*|upload\w*|mail\w*|include|a\s+copy\s+of|contact\s+information|responses?\s+to|ranked\s+list|letters?\s+of\s+(?:reference|recommendation))\b/i;
const REQUIREMENT_RULES: ReadonlyArray<{ factKey: string; value: RegExp }> = [
  { factKey: "requirements.reference-letters", value: /((?:\d+|one|two|three|four|five|six)\s+(?:letters?\s+of\s+)?(?:reference|recommendation)s?(?:\s+letters?)?)/i },
  { factKey: "requirements.transcripts", value: /((?:a\s+copy\s+of\s+your\s+|official\s+|unofficial\s+)?transcripts?)/i },
  { factKey: "requirements.essay-questions", value: /((?:responses?\s+to\s+)?(?:\d+|one|two|three|four|five|six)\s+(?:application\s+)?essay\s+questions?)/i },
  { factKey: "requirements.preferred-mentors", value: /((?:ranked\s+list\s+of\s+(?:top\s+)?(?:\d+|one|two|three|four|five|six)\s+)?preferred\s+mentors?)/i },
  { factKey: "requirements.citizenship", value: /((?:u\.?s\.?\s+citizens?(?:(?:,\s*)?or\s+permanent\s+residents?)?|permanent\s+residents?))/i },
];

function splitLines(text: string): ExtractedSentence[] {
  const lines: ExtractedSentence[] = [];
  let offset = 0;
  for (const raw of text.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed) {
      const start = offset + raw.indexOf(trimmed);
      lines.push({ text: trimmed, start, end: start + trimmed.length, index: lines.length });
    }
    offset += raw.length + 1;
  }
  return lines;
}

/**
 * Deterministic rule-based extraction over the stored excerpt. It never infers
 * an absent value and never invents a fact key.
 */
export function extractDeterministicClaims(input: {
  text: string;
  retrievedAt: Date;
  extractorVersion?: string;
  structuredData?: unknown;
  links?: Array<{ title: string; url: string }>;
}): ClaimCandidate[] {
  const base = { observedAt: input.retrievedAt, extractorVersion: input.extractorVersion ?? CLAIM_EXTRACTOR_VERSION };
  const sentences = splitSentences(input.text);
  const claims: ClaimCandidate[] = [];
  const facts = new Set<string>();
  const deadlineCandidates: Array<{ sentence: ExtractedSentence; value: string; role: DateRole }> = [];

  for (const sentence of sentences) {
    const dates = datesIn(sentence.text);
    const aboutApplications = APPLICATION_CONTEXT.test(sentence.text);
    for (let position = 0; position < dates.length; position += 1) {
      const date = dates[position];
      const following = dates[position + 1];
      const between = following
        ? sentence.text.slice(date.index + date.value.length, following.index)
        : "";
      if (following && aboutApplications && RANGE_TAIL.test(between)) {
        // An application window names its first and last day, and the deadline is
        // the day it closes: "accepted Nov. 1st, 2026 - Jan. 15th, 2027" opens on
        // the first date and is due on the second, never on the first.
        deadlineCandidates.push({ sentence, value: following.value, role: "application_deadline" });
        position += 1;
        continue;
      }
      const role = roleOfDateWindow(sentence.text.slice(0, date.index));
      if (aboutApplications && role === "application_deadline") {
        deadlineCandidates.push({ sentence, value: date.value, role });
      }
    }

    if (!facts.has("cost.amount_total")) {
      const match = COST_AMOUNT.exec(sentence.text);
      if (match && COST_TRIGGER.test(sentence.text) && !FUNDING_CONTEXT.test(sentence.text)) {
        const currencyToken = (match[1] ?? match[4] ?? "").trim();
        const amount = (match[2] ?? match[3] ?? "").trim();
        const normalized = normalizeDecimal(amount);
        const currency = normalizeCurrency(currencyToken);
        if (normalized && currency) {
          claims.push(claimForSentence(
            "cost.amount_total",
            amount,
            sentence,
            {
              normalizedValue: normalized,
              status: "stated",
              rule: "decimal-amount-v1",
              currency,
              unit: "total",
              valueJson: { amount: normalized, currency },
            },
            base,
          ));
          facts.add("cost.amount_total");
        }
      }
    }

    if (!facts.has("cost.is_free")) {
      const match = FREE_PATTERN.exec(sentence.text);
      if (match) {
        claims.push(claimForSentence(
          "cost.is_free",
          match[0],
          sentence,
          { normalizedValue: "true", status: "stated", rule: "explicit-boolean-v1" },
          base,
        ));
        facts.add("cost.is_free");
      }
    }

    if (!facts.has("eligibility.education")) {
      const value = ELIGIBILITY_TARGET.exec(sentence.text)?.[1]?.trim();
      if (value && value.length >= 3 && value.length <= 120 && EDUCATION_LEVEL_HEAD.test(value)) {
        claims.push(claimForSentence(
          "eligibility.education",
          value,
          sentence,
          { normalizedValue: value.replace(/\s+/g, " ").trim(), status: "stated" },
          base,
        ));
        facts.add("eligibility.education");
      }
    }

    if (!facts.has("eligibility.fields")) {
      const value = FIELD_OF_STUDY.exec(sentence.text)?.[1]?.trim();
      if (value && value.length >= 3 && value.length <= 120 && !/\d/.test(value)) {
        const normalized = normalizeList(value);
        if (normalized) {
          claims.push(claimForSentence(
            "eligibility.fields",
            value,
            sentence,
            { normalizedValue: normalized, status: "stated" },
            base,
          ));
          facts.add("eligibility.fields");
        }
      }
    }
  }

  if (!facts.has("deadline") && deadlineCandidates.length) {
    const dates = deadlineCandidates.map((candidate) => normalizeIsoDate(candidate.value));
    const distinct = [...new Set(dates.filter((value): value is string => value !== null))];
    const agreed = dates.length > 0 && dates.every((value) => value !== null) && distinct.length === 1;
    const chosen = deadlineCandidates[0];
    const normalized = agreed ? distinct[0] ?? null : null;
    claims.push(claimForSentence(
      "deadline",
      chosen.value,
      chosen.sentence,
      {
        normalizedValue: normalized,
        status: normalized ? "stated" : "ambiguous",
        rule: "iso-date-v1",
        valueJson: normalized
          ? { date: normalized, qualifier: "exact", role: "application_deadline" }
          : {
            qualifier: "ambiguous",
            role: "application_deadline",
            candidates: deadlineCandidates.map((candidate) => candidate.value),
          },
      },
      base,
    ));
    facts.add("deadline");
  }

  const lines = splitLines(input.text);
  let inRequirementList = false;
  for (let position = 0; position < lines.length; position += 1) {
    const line = lines[position];
    const previous = lines[position - 1];
    if (!previous || /\n\s*\n/.test(input.text.slice(previous.end, line.start))) inRequirementList = false;
    const ownContext = REQUIREMENT_CONTEXT.test(line.text);
    if (!ownContext && !inRequirementList) continue;
    if (/:\s*$/.test(line.text)) inRequirementList = true;
    // A page can break one list item across two lines ("U.S. citizens, or" then
    // "Permanent residents of the United States"), so an item that stops on a
    // conjunction is quoted together with the line that finishes it.
    const next = lines[position + 1];
    const span = next && /\bor\b\s*[,.]?\s*$/i.test(line.text)
      ? { ...line, text: input.text.slice(line.start, next.end), end: next.end }
      : line;
    for (const rule of REQUIREMENT_RULES) {
      if (facts.has(rule.factKey)) continue;
      const value = rule.value.exec(span.text)?.[1]?.trim();
      if (!value || value.length < 3 || value.length > 160) continue;
      claims.push(claimForSentence(
        rule.factKey,
        value,
        span,
        { normalizedValue: value.replace(/\s+/g, " ").trim(), status: "stated" },
        base,
      ));
      facts.add(rule.factKey);
    }
  }

  if (!facts.has("application.url") && input.links?.length) {
    for (const link of input.links) {
      if (!/\b(?:apply|application)\b/i.test(`${link.title} ${link.url}`)) continue;
      // The URL itself must appear in the page text; an href alone is not a
      // quotable statement and cannot be bound to a claim.
      const index = input.text.indexOf(link.url);
      if (index < 0) continue;
      let normalized: string | null = null;
      try {
        normalized = canonicalizeSourceUrl(link.url);
      } catch {
        normalized = null;
      }
      if (!normalized) continue;
      claims.push({
        factKey: "application.url",
        originalValue: link.url,
        normalizedValue: normalized,
        valueText: link.url,
        quote: link.url,
        locator: {
          paragraph: null,
          charStart: index,
          charEnd: index + link.url.length,
          selector: "text_span",
        },
        claimStatus: "stated",
        confidence: 0.7,
        extractionMethod: "deterministic_rule",
        extractorVersion: base.extractorVersion,
        normalizationRule: "canonical-url-v1",
        observedAt: base.observedAt,
        extractedAt: base.observedAt,
        lastConfirmedAt: base.observedAt,
      });
      facts.add("application.url");
      break;
    }
  }

  if (!facts.has("description") && sentences.length) {
    const first = sentences[0];
    const excerpt = first.text.slice(0, 480);
    claims.push(claimForSentence(
      "description",
      excerpt,
      first,
      { normalizedValue: excerpt.replace(/\s+/g, " ").trim(), status: "stated", rule: "collapse-whitespace-v1" },
      base,
    ));
  }

  return claims;
}
