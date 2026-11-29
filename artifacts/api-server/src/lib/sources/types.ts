import type { AuthorityPageKind } from "../provenance/authority.ts";
import type { PagePublicationSignals } from "../provenance/publication.ts";

export type SourceCapability =
  | "search"
  | "fetch"
  | "rss"
  | "atom"
  | "api"
  | "structured_data"
  | "pagination";

export type SourceTermsStatus = "allowed" | "restricted" | "unknown";

export type SourceDefinition = {
  key: string;
  name: string;
  sourceType: "search_provider" | "catalog" | "official_website";
  baseUrl: string;
  adapterKey: string;
  enabled: boolean;
  capabilities: Partial<Record<SourceCapability, boolean>>;
  rateLimit: { requestsPerMinute: number };
  timeoutMs: number;
  /** Terms for calling the provider's API or search endpoint. */
  termsStatus: SourceTermsStatus;
  /** Terms for cataloguing content retrieved through this adapter, when reviewed. */
  contentTermsStatus?: SourceTermsStatus;
  /** Explicit reuse ceiling for sources whose terms do not permit excerpting. */
  reusePolicy?: "link_only" | "quote_only" | "excerpt";
};

export type SourceSearchInput = {
  queries: string[];
  limit: number;
  /** Owner-run context for provider history and catalog ranking; never a visibility grant. */
  runId?: string;
  userId?: string;
};

export type SourceCandidate = {
  title: string;
  url: string;
  snippet: string;
  domain: string;
  sourceKey: string;
  rawMetadata: Record<string, unknown>;
  /** Search query that produced this result, when the provider exposes it. */
  query?: string;
  /** Provider result rank, when known. Discovery metadata only. */
  rank?: number;
};

export type SourcePageLinkView = {
  title: string;
  url: string;
  domain: string;
};

export type SourcePageValidators = {
  etag?: string | null;
  lastModified?: string | null;
};

export type SourceFetchOptions = {
  validators?: SourcePageValidators;
  previousPage?: SourcePageView;
};

export type SourcePageView = {
  finalUrl: string;
  title: string;
  domain: string;
  retrievedAt: Date;
  textContent: string;
  links: SourcePageLinkView[];
  publishedAt?: Date | null;
  publisherName?: string | null;
  organizerName?: string | null;
  declaredOriginUrl?: string | null;
  httpStatus?: number | null;
  contentType?: string | null;
  etag?: string | null;
  lastModified?: string | null;
  notModified?: boolean;
  /** Publication metadata read from the page itself; absent for a synthesised view. */
  publication?: PagePublicationSignals | null;
  /** Parsed JSON-LD declarations, when the fetched page supplied valid structured data. */
  structuredData?: unknown;
  /** Explicit document role supplied by a structured official adapter. */
  pageKind?: AuthorityPageKind | null;
  /** False when the adapter is licensed to supply metadata but not extractable content. */
  extractClaims?: boolean;
};

export type SourceAdapterErrorCode =
  | "timeout"
  | "network"
  | "rate_limited"
  | "provider_unavailable"
  | "blocked"
  | "unauthorized"
  | "invalid_url"
  | "ssrf_blocked"
  | "unsupported"
  | "parse_error"
  | "terms_restricted"
  | "validation";

export class SourceAdapterError extends Error {
  readonly code: SourceAdapterErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAfterMs?: number;

  constructor(
    code: SourceAdapterErrorCode,
    message: string,
    options: { retryable?: boolean; httpStatus?: number; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = "SourceAdapterError";
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.httpStatus = options.httpStatus;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export type SourceErrorView = {
  code: SourceAdapterErrorCode;
  message: string;
  retryable: boolean;
  httpStatus?: number;
  retryAfterMs?: number;
};

export type SourceSearchOutcome = {
  sourceKey: string;
  status: "ok" | "error";
  candidates: SourceCandidate[];
  resultCount: number;
  error: SourceErrorView | null;
};

export type SourceHealth = {
  status: "unknown" | "healthy" | "degraded" | "blocked";
  reason?: string;
};

export type SourceAdapter = {
  readonly key: string;
  readonly definition: SourceDefinition;
  validateConfig(): { ok: boolean; reason?: string };
  getCapabilities(): Partial<Record<SourceCapability, boolean>>;
  getHealth(): SourceHealth;
  search(input: SourceSearchInput): Promise<SourceCandidate[]>;
  /** Fixed official feed entries or exact pre-authorized pages; never a web search. */
  discover?(): Promise<SourceCandidate[]>;
  fetch?(url: string, options?: SourceFetchOptions): Promise<SourcePageView>;
  normalize(raw: unknown): SourceCandidate[];
};

export function toSourceErrorView(error: unknown): SourceErrorView {
  if (error instanceof SourceAdapterError) {
    return {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      ...(error.httpStatus != null ? { httpStatus: error.httpStatus } : {}),
      ...(error.retryAfterMs != null ? { retryAfterMs: error.retryAfterMs } : {}),
    };
  }
  return { code: "network", message: "The source request failed.", retryable: true };
}
