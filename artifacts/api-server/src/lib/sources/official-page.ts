import { canonicalizeSourceUrl, fetchReadablePage, SourcePageError } from "../research-source.ts";
import { readOperatorOwnershipEntries } from "../provenance/operator-ownership.ts";
import { assertSourceRobotsAllowed, fetchRobotsTxt, type RobotsFetcher } from "./robots.ts";
import {
  SourceAdapterError,
  type SourceAdapter,
  type SourceCandidate,
  type SourceCapability,
  type SourceDefinition,
  type SourceFetchOptions,
  type SourceHealth,
  type SourcePageView,
  type SourceSearchInput,
} from "./types.ts";

export const OFFICIAL_PAGE_SOURCE: SourceDefinition = {
  key: "official_web",
  name: "Official website page",
  sourceType: "official_website",
  baseUrl: "https://",
  adapterKey: "official_page",
  enabled: true,
  capabilities: { search: false, fetch: true, structured_data: false },
  rateLimit: { requestsPerMinute: 30 },
  timeoutMs: 8_000,
  termsStatus: "allowed",
  contentTermsStatus: "allowed",
};

export function mapPageError(error: unknown): SourceAdapterError {
  if (error instanceof SourceAdapterError) return error;
  if (!(error instanceof SourcePageError)) {
    return new SourceAdapterError("network", "The source page could not be retrieved.", { retryable: true });
  }
  const status = error.status;
  const message = error.message;
  if (status === 429) {
    return new SourceAdapterError("rate_limited", "The source page is rate limiting requests.", {
      retryable: true,
      httpStatus: status,
    });
  }
  if (status != null && status >= 500) {
    return new SourceAdapterError("provider_unavailable", "The source site is temporarily unavailable.", {
      retryable: true,
      httpStatus: status,
    });
  }
  if (status === 401) {
    return new SourceAdapterError("unauthorized", "The source page requires authorization.", {
      retryable: false,
      httpStatus: status,
    });
  }
  if (status != null && status >= 400) {
    return new SourceAdapterError("blocked", "The source page refused the request.", {
      retryable: false,
      httpStatus: status,
    });
  }
  if (/timed out/i.test(message)) {
    return new SourceAdapterError("timeout", "The source page request timed out.", { retryable: true });
  }
  if (/private and local|credentials|non-standard ports/i.test(message)) {
    return new SourceAdapterError("ssrf_blocked", "The source URL is not allowed by the network policy.");
  }
  if (/machine-check interstitial/i.test(message)) {
    return new SourceAdapterError(
      "blocked",
      "The source site answered with a machine-check page. The challenge was not attempted.",
      { retryable: false },
    );
  }
  if (/URL is invalid/i.test(message)) {
    return new SourceAdapterError("invalid_url", "The source URL is invalid.");
  }
  if (/host could not be resolved/i.test(message)) {
    return new SourceAdapterError("network", "The source host could not be resolved.", { retryable: true });
  }
  if (/redirect limit|response-size limit|unsupported content type|enough readable text/i.test(message)) {
    return new SourceAdapterError("unsupported", message);
  }
  return new SourceAdapterError("network", "The source page could not be retrieved.", { retryable: true });
}

function titleFromPageUrl(url: string): string {
  const segment = new URL(url).pathname.split("/").filter(Boolean).at(-1) ?? "Official opportunity";
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    decoded = segment;
  }
  const words = decoded.replace(/\.(?:html?|php)$/i, "").replace(/[-_]+/g, " ").trim();
  return words.replace(/\b\w/g, (letter) => letter.toUpperCase()).slice(0, 500) || "Official opportunity";
}

export class OfficialPageAdapter implements SourceAdapter {
  readonly key = OFFICIAL_PAGE_SOURCE.key;
  readonly definition = OFFICIAL_PAGE_SOURCE;
  private readonly fetchImpl: typeof fetchReadablePage;
  private readonly fetchRobots: RobotsFetcher;
  private readonly env: NodeJS.ProcessEnv;

  constructor(deps: { fetchPage?: typeof fetchReadablePage; fetchRobots?: RobotsFetcher; env?: NodeJS.ProcessEnv } = {}) {
    this.fetchImpl = deps.fetchPage ?? fetchReadablePage;
    this.fetchRobots = deps.fetchRobots ?? ((url) => fetchRobotsTxt(url, { timeoutMs: OFFICIAL_PAGE_SOURCE.timeoutMs }));
    this.env = deps.env ?? process.env;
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

  async search(_input: SourceSearchInput): Promise<SourceCandidate[]> {
    throw new SourceAdapterError("unsupported", "The official page adapter does not run searches.");
  }

  async discover(): Promise<SourceCandidate[]> {
    return readOperatorOwnershipEntries(this.env)
      .filter((entry) => entry.discoverable !== false)
      .map((entry) => {
        const url = new URL(canonicalizeSourceUrl(entry.canonicalUrl));
        return {
          title: titleFromPageUrl(url.toString()),
          url: url.toString(),
          snippet: "",
          domain: url.hostname,
          sourceKey: this.key,
          rawMetadata: { retrievalMethod: "approved_page", operatorApproved: true },
        };
      });
  }

  async fetch(url: string, options: SourceFetchOptions = {}): Promise<SourcePageView> {
    try {
      const page = await this.fetchImpl(url, {
        ...options,
        beforeRequest: (currentUrl) => assertSourceRobotsAllowed(currentUrl.toString(), this.fetchRobots),
      });
      const publication = page.publication ?? null;
      return {
        finalUrl: page.finalUrl,
        title: page.title,
        domain: page.domain,
        retrievedAt: page.retrievedAt,
        textContent: page.textContent,
        links: page.links,
        structuredData: page.structuredData,
        publication,
        publishedAt: publication?.publishedAt ?? null,
        publisherName: publication?.declaredPublisher ?? null,
        httpStatus: page.httpStatus ?? null,
        contentType: page.contentType ?? null,
        etag: page.etag ?? null,
        lastModified: page.lastModified ?? null,
        notModified: page.notModified ?? false,
      };
    } catch (error) {
      throw mapPageError(error);
    }
  }

  normalize(raw: unknown): SourceCandidate[] {
    if (!raw || typeof raw !== "object") return [];
    const page = raw as { finalUrl?: unknown; title?: unknown; domain?: unknown };
    if (typeof page.finalUrl !== "string" || typeof page.title !== "string") return [];
    return [{
      title: page.title,
      url: page.finalUrl,
      snippet: "",
      domain: typeof page.domain === "string" ? page.domain : "",
      sourceKey: this.key,
      rawMetadata: { retrievalMethod: "page_fetch" },
    }];
  }
}
