import { canonicalizeSourceUrl, MAX_PROVIDER_BYTES, REQUEST_TIMEOUT_MS } from "../research-source.ts";
import {
  SourceAdapterError,
  type SourceAdapter,
  type SourceCandidate,
  type SourceCapability,
  type SourceDefinition,
  type SourceHealth,
  type SourcePageView,
  type SourceSearchInput,
} from "./types.ts";

const TED_SEARCH_URL = "https://api.ted.europa.eu/v3/notices/search";
const TED_NOTICE_ORIGIN = "https://ted.europa.eu";
const TED_PUBLISHER = "Publications Office of the European Union";
const TED_FIELDS = [
  "notice-identifier",
  "publication-number",
  "publication-date",
  "title-proc",
  "description-proc",
  "deadline-receipt-tender-date-lot",
  "deadline-receipt-tender-time-lot",
  "estimated-value-proc",
  "estimated-value-cur-proc",
  "buyer-name",
  "links",
] as const;

export const TED_SOURCE: SourceDefinition = {
  key: "ted",
  name: "TED public procurement notices",
  sourceType: "catalog",
  baseUrl: "https://api.ted.europa.eu",
  adapterKey: "ted",
  enabled: true,
  capabilities: { search: true, fetch: true, api: true, structured_data: true, pagination: false },
  rateLimit: { requestsPerMinute: 30 },
  timeoutMs: 8_000,
  termsStatus: "allowed",
  contentTermsStatus: "allowed",
};

type TedNotice = Record<string, unknown>;
export type TedSearchResponse = {
  notices: TedNotice[];
  totalNoticeCount: number;
  timedOut: boolean;
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function strings(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
}

function localized(value: unknown, language = "eng"): string {
  const direct = strings(value);
  if (direct.length) return direct[0];
  const values = record(value);
  if (!values) return "";
  const preferred = strings(values[language]);
  if (preferred.length) return preferred[0];
  for (const item of Object.values(values)) {
    const fallback = strings(item);
    if (fallback.length) return fallback[0];
  }
  return "";
}

function compact(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function publicationNumber(notice: TedNotice): string {
  const value = localized(notice["publication-number"]);
  return /^\d{6}-\d{4}$/.test(value) ? value : "";
}

function noticeUrl(notice: TedNotice): string | null {
  const number = publicationNumber(notice);
  return number ? `${TED_NOTICE_ORIGIN}/en/notice/-/detail/${number}` : null;
}

function datePart(value: unknown): string | null {
  const match = localized(value).match(/^(\d{4}-\d{2}-\d{2})/);
  return match?.[1] ?? null;
}

function deadlineDates(notice: TedNotice): string[] {
  return [...new Set(strings(notice["deadline-receipt-tender-date-lot"])
    .map(datePart)
    .filter((value): value is string => value !== null))].sort();
}

function deadlineTimes(notice: TedNotice): string[] {
  return [...new Set(strings(notice["deadline-receipt-tender-time-lot"])
    .map((value) => value.match(/^(\d{2}:\d{2}(?::\d{2})?)/)?.[1] ?? "")
    .filter(Boolean))].sort();
}

function parsePublicationDate(value: string | null): Date | null {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) return null;
  return date;
}

function numericValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

async function readLimitedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_PROVIDER_BYTES) {
    await response.body?.cancel().catch(() => undefined);
    throw new SourceAdapterError("unsupported", "The TED response exceeded the size limit.");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SourceAdapterError("parse_error", "TED returned an unreadable response.");
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_PROVIDER_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new SourceAdapterError("unsupported", "The TED response exceeded the size limit.");
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new SourceAdapterError("parse_error", "TED returned invalid JSON.");
  }
}

export function mapTedError(error: unknown): SourceAdapterError {
  if (error instanceof SourceAdapterError && error.httpStatus == null) return error;
  const status = error && typeof error === "object"
    ? ("httpStatus" in error && typeof error.httpStatus === "number"
      ? error.httpStatus
      : "status" in error && typeof error.status === "number"
        ? error.status
        : undefined)
    : undefined;
  if (status === 429) {
    return new SourceAdapterError("rate_limited", "TED is rate limiting requests.", {
      retryable: true,
      httpStatus: status,
    });
  }
  if (status != null && status >= 500) {
    return new SourceAdapterError("provider_unavailable", "TED is temporarily unavailable.", {
      retryable: true,
      httpStatus: status,
    });
  }
  if (status === 401 || status === 403) {
    return new SourceAdapterError("blocked", "TED refused the request.", {
      retryable: false,
      httpStatus: status,
    });
  }
  if (status != null) {
    return new SourceAdapterError("validation", "TED rejected the search request.", {
      retryable: false,
      httpStatus: status,
    });
  }
  if (error instanceof Error && error.name === "AbortError") {
    return new SourceAdapterError("timeout", "The TED request timed out.", { retryable: true });
  }
  return new SourceAdapterError("network", "The TED request failed.", { retryable: true });
}

export async function searchTed(
  query: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; limit?: number } = {},
): Promise<TedSearchResponse> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  try {
    const response = await fetchImpl(TED_SEARCH_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query,
        fields: TED_FIELDS,
        limit: Math.max(1, Math.min(options.limit ?? 5, 250)),
        page: 1,
        scope: "ACTIVE",
        onlyLatestVersions: true,
      }),
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new SourceAdapterError("network", `TED returned HTTP ${response.status}.`, {
        retryable: response.status === 429 || response.status >= 500,
        httpStatus: response.status,
      });
    }
    const payload = await readLimitedJson(response);
    const envelope = record(payload);
    const notices = Array.isArray(envelope?.notices)
      ? envelope.notices.filter((notice): notice is TedNotice => record(notice) !== null)
      : [];
    if (!envelope || !Array.isArray(envelope.notices)) {
      throw new SourceAdapterError("parse_error", "TED returned an invalid search response.");
    }
    if (envelope.timedOut === true) {
      throw new SourceAdapterError("provider_unavailable", "The TED search timed out.", { retryable: true });
    }
    return {
      notices,
      totalNoticeCount: typeof envelope.totalNoticeCount === "number" ? envelope.totalNoticeCount : notices.length,
      timedOut: false,
    };
  } catch (error) {
    if (error instanceof SourceAdapterError && error.httpStatus != null) throw mapTedError(error);
    if (error instanceof SourceAdapterError) throw error;
    if (controller.signal.aborted) {
      throw new SourceAdapterError("timeout", "The TED request timed out.", { retryable: true });
    }
    throw new SourceAdapterError("network", "The TED request failed.", { retryable: true });
  } finally {
    clearTimeout(timeout);
  }
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10).replace(/-/g, "");
}

function queryTerms(query: string): string[] {
  const stop = new Set(["about", "after", "and", "before", "find", "for", "from", "into", "only", "opportunities", "opportunity", "please", "that", "the", "this", "with"]);
  return [...new Set((query.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}+-]{1,80}/gu) ?? [])
    .filter((term) => !stop.has(term)))].slice(0, 6);
}

export function buildTedQuery(query: string, now = new Date()): string {
  const terms = queryTerms(query);
  const title = terms.length
    ? `(${terms.map((term) => `title-proc ~ "${term.replace(/["\\]/g, "")}"`).join(" OR ")}) AND `
    : "";
  return `${title}deadline-receipt-tender-date-lot >= ${utcDay(now)}`;
}

function toCandidate(notice: TedNotice, sourceKey: string, query?: string, rank?: number): SourceCandidate | null {
  const title = compact(localized(notice["title-proc"]));
  const url = noticeUrl(notice);
  if (!title || !url) return null;
  let canonical: string;
  try {
    canonical = canonicalizeSourceUrl(url);
  } catch {
    return null;
  }
  const description = compact(localized(notice["description-proc"]));
  const dates = deadlineDates(notice);
  return {
    title,
    url,
    snippet: description.slice(0, 2_000),
    domain: "ted.europa.eu",
    sourceKey,
    rawMetadata: {
      retrievalMethod: "official_api",
      provider: "ted",
      attribution: TED_PUBLISHER,
      publicationNumber: publicationNumber(notice),
      noticeIdentifier: localized(notice["notice-identifier"]),
      deadlineDates: dates,
      contractingAuthority: localized(notice["buyer-name"]),
    },
    ...(query ? { query } : {}),
    ...(rank != null ? { rank } : {}),
  };
}

export function mapTedResults(raw: unknown, sourceKey = TED_SOURCE.key): SourceCandidate[] {
  const envelope = record(raw);
  const notices = Array.isArray(envelope) ? envelope : envelope?.notices;
  if (!Array.isArray(notices)) {
    throw new SourceAdapterError("parse_error", "TED returned an invalid search response.");
  }
  return notices.map((notice) => toCandidate(record(notice) ?? {}, sourceKey))
    .filter((candidate): candidate is SourceCandidate => candidate !== null);
}

function noticeText(notice: TedNotice, url: string): string {
  const lines = [compact(localized(notice["title-proc"]))];
  const buyer = localized(notice["buyer-name"]);
  if (buyer) lines.push(`Contracting authority: ${compact(buyer)}`);
  const published = datePart(notice["publication-date"]);
  if (published) lines.push(`Publication date: ${published}`);
  for (const date of deadlineDates(notice)) lines.push(`Submission deadline: ${date}`);
  for (const time of deadlineTimes(notice)) lines.push(`Submission deadline time: ${time}`);
  const value = numericValue(notice["estimated-value-proc"]);
  const currency = localized(notice["estimated-value-cur-proc"]);
  if (value !== null && currency) {
    lines.push(`Estimated procurement value: ${value} ${currency}`);
  }
  const description = compact(localized(notice["description-proc"]));
  if (description) lines.push("Description:", description);
  lines.push(`Official notice: ${url}`);
  return lines.filter(Boolean).join("\n");
}

export class TedAdapter implements SourceAdapter {
  readonly key = TED_SOURCE.key;
  readonly definition = TED_SOURCE;
  private readonly searchImpl: typeof searchTed;
  private readonly now: () => Date;
  private readonly notices = new Map<string, TedNotice>();

  constructor(deps: { search?: typeof searchTed; now?: () => Date } = {}) {
    this.searchImpl = deps.search ?? searchTed;
    this.now = deps.now ?? (() => new Date());
  }

  validateConfig() {
    return { ok: true };
  }

  getCapabilities(): Partial<Record<SourceCapability, boolean>> {
    return this.definition.capabilities;
  }

  getHealth(): SourceHealth {
    return { status: "unknown" };
  }

  async search(input: SourceSearchInput): Promise<SourceCandidate[]> {
    const candidates: SourceCandidate[] = [];
    const seen = new Set<string>();
    for (const query of input.queries.slice(0, 4)) {
      if (candidates.length >= input.limit) break;
      const trimmed = query.trim();
      if (!trimmed) continue;
      let response: TedSearchResponse;
      try {
        response = await this.searchImpl(buildTedQuery(trimmed, this.now()), {
          limit: input.limit,
          timeoutMs: this.definition.timeoutMs,
        });
      } catch (error) {
        throw mapTedError(error);
      }
      for (const [index, notice] of response.notices.entries()) {
        if (candidates.length >= input.limit) break;
        const candidate = toCandidate(notice, this.key, trimmed, index + 1);
        if (!candidate) continue;
        const canonical = canonicalizeSourceUrl(candidate.url);
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        this.notices.set(canonical, notice);
        candidates.push(candidate);
      }
    }
    return candidates;
  }

  async fetch(url: string): Promise<SourcePageView> {
    let canonical: string;
    try {
      canonical = canonicalizeSourceUrl(url);
    } catch {
      throw new SourceAdapterError("invalid_url", "The TED notice URL is invalid.");
    }
    const parsed = new URL(canonical);
    const number = parsed.pathname.match(/\/notice\/-\/detail\/(\d{6}-\d{4})$/)?.[1];
    if (parsed.origin !== TED_NOTICE_ORIGIN || !number) {
      throw new SourceAdapterError("invalid_url", "Only official TED notice URLs are supported.");
    }
    let notice = this.notices.get(canonical);
    if (!notice) {
      const response = await this.searchImpl(`publication-number = "${number}"`, {
        limit: 1,
        timeoutMs: this.definition.timeoutMs,
      });
      notice = response.notices.find((item) => publicationNumber(item) === number);
    }
    if (!notice) throw new SourceAdapterError("unsupported", "The TED notice could not be retrieved.");
    this.notices.set(canonical, notice);
    const publishedAt = parsePublicationDate(datePart(notice["publication-date"]));
    return {
      finalUrl: canonical,
      title: compact(localized(notice["title-proc"])),
      domain: parsed.hostname,
      retrievedAt: this.now(),
      textContent: noticeText(notice, canonical),
      links: [],
      structuredData: notice,
      publication: {
        host: parsed.hostname,
        publishedAt,
        publishedAtOrigin: null,
        declaredPublisher: TED_PUBLISHER,
        selfReferentialIdentity: false,
        selfCanonical: true,
        legalEntityDeclared: false,
      },
      publishedAt,
      publisherName: TED_PUBLISHER,
      organizerName: compact(localized(notice["buyer-name"])) || null,
      pageKind: "procurement_notice",
      httpStatus: 200,
      contentType: "application/json",
    };
  }

  normalize(raw: unknown): SourceCandidate[] {
    return mapTedResults(raw, this.key);
  }
}
