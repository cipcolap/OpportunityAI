import { fetchReadablePage, MAX_PROVIDER_BYTES, REQUEST_TIMEOUT_MS } from "../research-source.ts";
import { parseEcFeed, readLimitedXml, type EcFeedItem, type EcFeedSnapshot } from "./ec.ts";
import { mapPageError } from "./official-page.ts";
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

export const NSF_MAIN_FEED_URL = "https://www.nsf.gov/rss/rss_www_funding_pgm_annc_inf.xml";
export const NSF_UPCOMING_FEED_URL = "https://www.nsf.gov/rss/rss_www_funding-upcoming/rss.xml";
export const NSF_FEED_URLS = [NSF_MAIN_FEED_URL, NSF_UPCOMING_FEED_URL] as const;
export const NSF_MAX_RESPONSE_BYTES = MAX_PROVIDER_BYTES;
export const NSF_PUBLISHER = "NSF - U.S. National Science Foundation";
export const NSF_TEXT_POLICY_URL = "https://www.nsf.gov/policies/digital";

const NSF_ORIGIN = "https://www.nsf.gov";
const NSF_HOSTS = new Set(["www.nsf.gov", "nsf.gov"]);
const NSF_OPPORTUNITY_PATH = /^\/funding\/opportunities\/([a-z0-9]+(?:-[a-z0-9]+)*)\/(nsf\d{2}-\d{3})(?:\/solicitation)?\/?$/;
const NSF_FEED_CACHE_MS = 15 * 60_000;

export const NSF_SOURCE: SourceDefinition = {
  key: "nsf",
  name: "NSF Funding Opportunities",
  sourceType: "catalog",
  baseUrl: "https://www.nsf.gov/funding/opportunities",
  adapterKey: "nsf",
  enabled: true,
  capabilities: { search: false, fetch: true, rss: true, structured_data: true, api: false, pagination: false },
  rateLimit: { requestsPerMinute: 30 },
  timeoutMs: REQUEST_TIMEOUT_MS,
  termsStatus: "allowed",
  contentTermsStatus: "allowed",
};

export type NsfFeedSnapshot = EcFeedSnapshot & { feedUrl: string };

function compact(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function singleField(item: EcFeedItem, name: string): string {
  const values = item[name] ?? [];
  return values.length === 1 ? compact(values[0] ?? "") : "";
}

export function canonicalNsfUrl(value: string): string | null {
  try {
    const url = new URL(value);
    const match = NSF_OPPORTUNITY_PATH.exec(url.pathname);
    if (url.protocol !== "https:" || !NSF_HOSTS.has(url.hostname.toLowerCase()) || url.username || url.password ||
      (url.port !== "" && url.port !== "443") || url.search || url.hash || !match) return null;
    return `${NSF_ORIGIN}/funding/opportunities/${match[1]}/${match[2]}/solicitation`;
  } catch {
    return null;
  }
}

function documentNumber(identifier: string): string {
  const match = /^nsf(\d{2})-(\d{3})$/.exec(identifier);
  return match ? `NSF ${match[1]}-${match[2]}` : identifier.toUpperCase();
}

function descriptionText(item: EcFeedItem): string {
  return compact(singleField(item, "description")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, " "));
}

function parseNsfFeed(xml: string): EcFeedItem[] {
  try {
    return parseEcFeed(xml);
  } catch (error) {
    if (error instanceof SourceAdapterError && error.code === "parse_error") {
      throw new SourceAdapterError("parse_error", "The NSF feed contains invalid RSS.");
    }
    throw error;
  }
}

export function mapNsfFeed(
  xml: string,
  options: { feedUrl?: string; sourceKey?: string } = {},
): SourceCandidate[] {
  const feedUrl = options.feedUrl ?? NSF_MAIN_FEED_URL;
  const sourceKey = options.sourceKey ?? NSF_SOURCE.key;
  const candidates: SourceCandidate[] = [];
  const seen = new Set<string>();
  for (const [index, item] of parseNsfFeed(xml).entries()) {
    const title = singleField(item, "title").slice(0, 500);
    const link = singleField(item, "link");
    const canonicalUrl = canonicalNsfUrl(link);
    if (!title || !canonicalUrl || seen.has(canonicalUrl)) continue;
    seen.add(canonicalUrl);
    const identifier = new URL(canonicalUrl).pathname.split("/").filter(Boolean).at(-2)!;
    const guid = singleField(item, "guid");
    candidates.push({
      title,
      url: canonicalUrl,
      snippet: descriptionText(item).slice(0, 2_000),
      domain: "www.nsf.gov",
      sourceKey,
      rank: index + 1,
      rawMetadata: {
        retrievalMethod: "official_rss",
        provider: "nsf",
        attribution: NSF_PUBLISHER,
        feedUrl,
        documentNumber: documentNumber(identifier),
        solicitationPath: /\/solicitation\/?$/.test(new URL(link).pathname),
        ...(guid ? { guid } : {}),
        license: "NSF textual content is generally public domain; third-party visual media is excluded",
        licenseUrl: NSF_TEXT_POLICY_URL,
        contentScope: "NSF textual opportunity information only; linked application portals are not retrieved",
      },
    });
  }
  return candidates;
}

export function mapNsfFeeds(snapshots: readonly NsfFeedSnapshot[], sourceKey = NSF_SOURCE.key): SourceCandidate[] {
  const merged = new Map<string, SourceCandidate>();
  for (const snapshot of snapshots) {
    for (const candidate of mapNsfFeed(snapshot.xml, { feedUrl: snapshot.feedUrl, sourceKey })) {
      const previous = merged.get(candidate.url);
      if (!previous || (candidate.rawMetadata.solicitationPath === true && previous.rawMetadata.solicitationPath !== true)) {
        merged.set(candidate.url, candidate);
      }
    }
  }
  return [...merged.values()];
}

export async function fetchNsfFeed(
  feedUrl: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<NsfFeedSnapshot> {
  if (!(NSF_FEED_URLS as readonly string[]).includes(feedUrl)) {
    throw new SourceAdapterError("invalid_url", "Only the fixed official NSF feeds are supported.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? NSF_SOURCE.timeoutMs);
  try {
    const response = await fetchImpl(feedUrl, {
      method: "GET",
      headers: { accept: "application/rss+xml, application/xml, text/xml", "user-agent": "OpportunityAI source adapter" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const retryable = response.status === 429 || response.status >= 500;
      const code = response.status === 429 ? "rate_limited" : response.status >= 500 ? "provider_unavailable" : response.status === 401 || response.status === 403 ? "blocked" : "network";
      throw new SourceAdapterError(code, `The NSF feed returned HTTP ${response.status}.`, { retryable, httpStatus: response.status });
    }
    const { xml, contentType } = await readLimitedXml(response, { provider: "NSF", maxBytes: NSF_MAX_RESPONSE_BYTES });
    parseNsfFeed(xml);
    return { xml, contentType, httpStatus: response.status, feedUrl };
  } catch (error) {
    if (error instanceof SourceAdapterError) throw error;
    if (controller.signal.aborted) {
      throw new SourceAdapterError("timeout", "The NSF feed request timed out.", { retryable: true });
    }
    throw new SourceAdapterError("network", "The NSF feed request failed.", { retryable: true });
  } finally {
    clearTimeout(timeout);
  }
}

export class NsfAdapter implements SourceAdapter {
  readonly key = NSF_SOURCE.key;
  readonly definition = NSF_SOURCE;
  private readonly feedImpl: typeof fetchNsfFeed;
  private readonly pageImpl: typeof fetchReadablePage;
  private readonly now: () => Date;
  private readonly cached = new Map<string, SourceCandidate>();
  private feedLoadedAt: Date | null = null;

  constructor(deps: { fetchFeed?: typeof fetchNsfFeed; fetchPage?: typeof fetchReadablePage; now?: () => Date } = {}) {
    this.feedImpl = deps.fetchFeed ?? fetchNsfFeed;
    this.pageImpl = deps.fetchPage ?? fetchReadablePage;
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

  private async loadFeeds(): Promise<SourceCandidate[]> {
    const snapshots: NsfFeedSnapshot[] = [];
    for (const feedUrl of NSF_FEED_URLS) {
      snapshots.push(await this.feedImpl(feedUrl, { timeoutMs: this.definition.timeoutMs }));
    }
    const candidates = mapNsfFeeds(snapshots, this.key);
    this.cached.clear();
    for (const candidate of candidates) this.cached.set(candidate.url, candidate);
    this.feedLoadedAt = this.now();
    return candidates;
  }

  private feedIsCurrent(): boolean {
    if (!this.feedLoadedAt) return false;
    const age = this.now().getTime() - this.feedLoadedAt.getTime();
    return Number.isFinite(age) && age >= 0 && age <= NSF_FEED_CACHE_MS;
  }

  async search(_input: SourceSearchInput): Promise<SourceCandidate[]> {
    throw new SourceAdapterError("unsupported", "The NSF adapter discovers only its fixed official RSS feeds.");
  }

  async discover(): Promise<SourceCandidate[]> {
    return this.loadFeeds();
  }

  async fetch(url: string): Promise<SourcePageView> {
    const canonicalUrl = canonicalNsfUrl(url);
    if (!canonicalUrl) throw new SourceAdapterError("invalid_url", "Only official NSF opportunity URLs are supported.");
    let candidate = this.cached.get(canonicalUrl);
    if (!candidate || !this.feedIsCurrent()) candidate = (await this.loadFeeds()).find((item) => item.url === canonicalUrl);
    if (!candidate) throw new SourceAdapterError("unsupported", "No current NSF feed evidence exists for this opportunity.");

    let page;
    try {
      page = await this.pageImpl(canonicalUrl, { timeoutMs: this.definition.timeoutMs });
    } catch (error) {
      throw mapPageError(error);
    }
    if (canonicalNsfUrl(page.finalUrl) !== canonicalUrl) {
      throw new SourceAdapterError("unsupported", "The NSF page redirected away from the exact feed opportunity.");
    }
    const publication = page.publication ?? null;
    return {
      finalUrl: canonicalUrl,
      title: page.title || candidate.title,
      domain: "www.nsf.gov",
      retrievedAt: this.now(),
      textContent: page.textContent,
      links: [],
      structuredData: page.structuredData,
      publication,
      publishedAt: publication?.publishedAt ?? null,
      publisherName: publication?.declaredPublisher ?? null,
      organizerName: publication?.declaredPublisher ?? null,
      pageKind: "program_page",
      httpStatus: page.httpStatus ?? null,
      contentType: page.contentType ?? null,
    };
  }

  normalize(raw: unknown): SourceCandidate[] {
    const snapshots: NsfFeedSnapshot[] = [];
    if (typeof raw === "string") {
      snapshots.push({ xml: raw, feedUrl: NSF_MAIN_FEED_URL, contentType: "application/rss+xml", httpStatus: 200 });
    } else if (Array.isArray(raw)) {
      for (const value of raw) {
        if (value && typeof value === "object" && "xml" in value && typeof value.xml === "string") {
          snapshots.push({
            xml: value.xml,
            feedUrl: "feedUrl" in value && typeof value.feedUrl === "string" ? value.feedUrl : NSF_MAIN_FEED_URL,
            contentType: "contentType" in value && typeof value.contentType === "string" ? value.contentType : "application/rss+xml",
            httpStatus: "httpStatus" in value && typeof value.httpStatus === "number" ? value.httpStatus : 200,
          });
        }
      }
    } else if (raw && typeof raw === "object" && "xml" in raw && typeof raw.xml === "string") {
      snapshots.push({
        xml: raw.xml,
        feedUrl: "feedUrl" in raw && typeof raw.feedUrl === "string" ? raw.feedUrl : NSF_MAIN_FEED_URL,
        contentType: "contentType" in raw && typeof raw.contentType === "string" ? raw.contentType : "application/rss+xml",
        httpStatus: "httpStatus" in raw && typeof raw.httpStatus === "number" ? raw.httpStatus : 200,
      });
    }
    try {
      return snapshots.length ? mapNsfFeeds(snapshots, this.key) : [];
    } catch (error) {
      if (error instanceof SourceAdapterError && error.code === "parse_error") throw error;
      throw new SourceAdapterError("parse_error", "The NSF feed contains invalid RSS.");
    }
  }
}
