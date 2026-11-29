import { REQUEST_TIMEOUT_MS } from "../research-source.ts";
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

export const SSP_PAGE_URL = "https://ssp.org/getting-started/";
export const SSP_API_URL = "https://ssp.org/wp-json/wp/v2/pages/534";
export const SSP_ROBOTS_URL = "https://ssp.org/robots.txt";
export const SSP_PUBLISHER = "SSP International";
export const SSP_PROGRAM_TITLE = "Summer Science Program 2027";
export const SSP_MAX_RESPONSE_BYTES = 1_000_000;

const SSP_ORIGIN = "https://ssp.org";
const SSP_CACHE_MS = 15 * 60_000;
const SSP_USER_AGENT = "OpportunityAI source adapter";
const SSP_SUMMARY =
  "Summer Science Program 2027 is a five-week residential STEM research program for high school juniors. Published by SSP International.";

export const SSP_SOURCE: SourceDefinition = {
  key: "ssp",
  name: "Summer Science Program",
  sourceType: "catalog",
  baseUrl: SSP_PAGE_URL,
  adapterKey: "ssp",
  enabled: false,
  capabilities: { search: false, fetch: true, api: true, structured_data: true },
  rateLimit: { requestsPerMinute: 30 },
  timeoutMs: REQUEST_TIMEOUT_MS,
  termsStatus: "restricted",
  contentTermsStatus: "restricted",
  reusePolicy: "link_only",
};

type SspSnapshot = {
  candidate: SourceCandidate;
  page: SourcePageView;
  publishedAt: Date;
  modifiedAt: Date;
  retrievedAt: Date;
};

type RobotsRule = { allow: boolean; pattern: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value.trim() : "";
}

export function canonicalSspUrl(value: string): string | null {
  try {
    return new URL(value).href === SSP_PAGE_URL ? SSP_PAGE_URL : null;
  } catch {
    return null;
  }
}

function robotRuleRegex(pattern: string): RegExp {
  let source = "^";
  for (const character of pattern) {
    if (character === "*") source += ".*";
    else if (character === "$") source += "$";
    else source += character.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  }
  if (!pattern.endsWith("$")) source += ".*";
  return new RegExp(source);
}

export function sspRobotsAllows(
  robotsText: string,
  path: string,
  userAgent = SSP_USER_AGENT,
): boolean {
  const groups: Array<{ agents: string[]; rules: RobotsRule[] }> = [];
  let current: { agents: string[]; rules: RobotsRule[] } | null = null;
  let sawRule = false;
  for (const rawLine of robotsText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const directive = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (directive === "user-agent") {
      if (!current || sawRule) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      sawRule = false;
    } else if ((directive === "allow" || directive === "disallow") && current) {
      current.rules.push({ allow: directive === "allow", pattern: value });
      sawRule = true;
    }
  }

  const agent = userAgent.toLowerCase();
  const matchesAgent = (candidate: string) => candidate === agent || (agent.startsWith(candidate) && /[\s/]/.test(agent.slice(candidate.length, candidate.length + 1)));
  const rules = groups
    .filter((group) => group.agents.some((candidate) => candidate === "*" || matchesAgent(candidate)))
    .flatMap((group) => group.rules)
    .map((rule) => ({ ...rule, specificity: rule.pattern.length }))
    .filter((rule) => rule.pattern && robotRuleRegex(rule.pattern).test(path))
    .sort((left, right) => right.specificity - left.specificity);
  if (!rules.length) return true;
  const mostSpecific = rules[0]!;
  return rules
    .filter((rule) => rule.specificity === mostSpecific.specificity)
    .some((rule) => rule.allow);
}

export function assertSspRobotsAllowed(robotsText: string): void {
  for (const path of [new URL(SSP_API_URL).pathname, new URL(SSP_PAGE_URL).pathname]) {
    if (!sspRobotsAllows(robotsText, path)) {
      throw new SourceAdapterError("terms_restricted", `SSP robots rules do not permit ${path}.`);
    }
  }
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new SourceAdapterError("unsupported", "The SSP response exceeds the response-size limit.");
  }
  if (!response.body) throw new SourceAdapterError("unsupported", "The SSP response has no body.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SourceAdapterError("unsupported", "The SSP response exceeds the response-size limit.");
      }
      try {
        text += decoder.decode(value, { stream: true });
      } catch {
        await reader.cancel().catch(() => undefined);
        throw new SourceAdapterError("unsupported", "The SSP response must contain valid UTF-8.");
      }
    }
    try {
      text += decoder.decode();
    } catch {
      throw new SourceAdapterError("unsupported", "The SSP response must contain valid UTF-8.");
    }
    return text;
  } finally {
    reader.releaseLock();
  }
}

function validateContentType(response: Response, expected: "json" | "text"): void {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  const valid = expected === "json"
    ? /^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/.test(contentType)
    : /^text\/plain(?:\s*;|$)/.test(contentType);
  if (!valid) {
    throw new SourceAdapterError("unsupported", `The SSP endpoint returned unsupported content type ${contentType || "unknown"}.`);
  }
  const charset = /charset\s*=\s*["']?([^;"'\s]+)/i.exec(contentType)?.[1];
  if (charset && charset !== "utf-8") {
    throw new SourceAdapterError("unsupported", "The SSP endpoint must use UTF-8.");
  }
}

async function fetchSspResource(
  url: string,
  expected: "json" | "text",
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ text: string; httpStatus: number; contentType: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? SSP_SOURCE.timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { accept: expected === "json" ? "application/json" : "text/plain", "user-agent": SSP_USER_AGENT },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const retryable = response.status === 429 || response.status >= 500;
      const code = response.status === 429
        ? "rate_limited"
        : response.status >= 500
          ? "provider_unavailable"
          : response.status === 401 || response.status === 403
            ? "blocked"
            : "network";
      throw new SourceAdapterError(code, `The SSP endpoint returned HTTP ${response.status}.`, {
        retryable,
        httpStatus: response.status,
      });
    }
    validateContentType(response, expected);
    const text = await readLimitedText(response, SSP_MAX_RESPONSE_BYTES);
    return { text, httpStatus: response.status, contentType: response.headers.get("content-type") ?? "" };
  } catch (error) {
    if (error instanceof SourceAdapterError) throw error;
    if (controller.signal.aborted) {
      throw new SourceAdapterError("timeout", "The SSP request timed out.", { retryable: true });
    }
    throw new SourceAdapterError("network", "The SSP request failed.", { retryable: true });
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchSspRobots(
  url: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ text: string; httpStatus: number; contentType: string }> {
  if (url !== SSP_ROBOTS_URL) throw new SourceAdapterError("invalid_url", "Only the fixed SSP robots URL is supported.");
  return fetchSspResource(url, "text", options);
}

export async function fetchSspApi(
  url: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ payload: unknown; httpStatus: number; contentType: string }> {
  if (url !== SSP_API_URL) throw new SourceAdapterError("invalid_url", "Only the fixed official SSP API endpoint is supported.");
  const response = await fetchSspResource(url, "json", options);
  try {
    return { payload: JSON.parse(response.text), httpStatus: response.httpStatus, contentType: response.contentType };
  } catch {
    throw new SourceAdapterError("parse_error", "The SSP API returned invalid JSON.");
  }
}

function parseDeclaredInstant(value: string, now: Date, label: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new SourceAdapterError("parse_error", `The SSP ${label} is not a timezone-qualified timestamp.`);
  }
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.getTime() > now.getTime()) {
    throw new SourceAdapterError("parse_error", `The SSP ${label} is invalid or in the future.`);
  }
  return date;
}

export function mapSspPayload(payload: unknown, now = new Date()): SspSnapshot {
  if (!isRecord(payload) || payload.id !== 534 || stringField(payload, "slug") !== "getting-started" ||
    stringField(payload, "status") !== "publish" || stringField(payload, "link") !== SSP_PAGE_URL ||
    !isRecord(payload.title) || !stringField(payload.title, "rendered") ||
    !isRecord(payload.content) || typeof payload.content.rendered !== "string" ||
    typeof payload.date !== "string" || typeof payload.modified !== "string") {
    throw new SourceAdapterError("parse_error", "The SSP API payload does not identify the approved program page.");
  }

  const yoast = isRecord(payload.yoast_head_json) ? payload.yoast_head_json : null;
  if (!yoast || stringField(yoast, "canonical") !== SSP_PAGE_URL || !isRecord(yoast.schema) ||
    !Array.isArray(yoast.schema["@graph"])) {
    throw new SourceAdapterError("parse_error", "The SSP API payload has no valid canonical structured metadata.");
  }
  const graph = yoast.schema["@graph"].filter(isRecord);
  const webPage = graph.find((node) => stringField(node, "@type") === "WebPage" && stringField(node, "url") === SSP_PAGE_URL);
  const webSite = graph.find((node) => stringField(node, "@type") === "WebSite" && stringField(node, "@id") === `${SSP_ORIGIN}/#website`);
  const organization = graph.find((node) => stringField(node, "@type") === "Organization" &&
    stringField(node, "@id") === `${SSP_ORIGIN}/#organization` && stringField(node, "name") === SSP_PUBLISHER &&
    stringField(node, "url") === `${SSP_ORIGIN}/`);
  if (!webPage || !webSite || !organization || !isRecord(webPage.isPartOf) ||
    stringField(webPage.isPartOf, "@id") !== `${SSP_ORIGIN}/#website` || !isRecord(webSite.publisher) ||
    stringField(webSite.publisher, "@id") !== `${SSP_ORIGIN}/#organization`) {
    throw new SourceAdapterError("parse_error", "The SSP structured metadata does not bind the page to its publisher.");
  }

  const publishedAt = parseDeclaredInstant(stringField(webPage, "datePublished"), now, "publication date");
  const modifiedAt = parseDeclaredInstant(stringField(webPage, "dateModified"), now, "modification date");
  const body = payload.content.rendered.toLowerCase();
  const requiredFacts = [
    "summer science program",
    "residential",
    "five weeks",
    "high school juniors",
    "applications for summer science program 2027 will open on january 4, 2027",
  ];
  if (!requiredFacts.every((fact) => body.includes(fact))) {
    throw new SourceAdapterError("parse_error", "The SSP page no longer states the expected 2027 program facts.");
  }

  const candidate: SourceCandidate = {
    title: SSP_PROGRAM_TITLE,
    url: SSP_PAGE_URL,
    snippet: SSP_SUMMARY,
    domain: "ssp.org",
    sourceKey: SSP_SOURCE.key,
    rank: 1,
    rawMetadata: {
      retrievalMethod: "official_api",
      provider: "ssp",
      attribution: SSP_PUBLISHER,
      apiUrl: SSP_API_URL,
      pageId: 534,
      programCycle: 2027,
      contentScope: "Factual metadata and canonical link only; rendered page body is not stored",
      license: "No open-content license; link only",
    },
  };
  const structuredData = {
    "@type": "WebPage",
    name: SSP_PROGRAM_TITLE,
    url: SSP_PAGE_URL,
    datePublished: publishedAt.toISOString(),
    dateModified: modifiedAt.toISOString(),
    inLanguage: "en-US",
    publisher: { "@type": "Organization", name: SSP_PUBLISHER, url: SSP_ORIGIN },
  };
  const page: SourcePageView = {
    finalUrl: SSP_PAGE_URL,
    title: SSP_PROGRAM_TITLE,
    domain: "ssp.org",
    retrievedAt: now,
    textContent: SSP_SUMMARY,
    links: [],
    structuredData,
    publication: {
      host: "ssp.org",
      publishedAt,
      publishedAtOrigin: "jsonld",
      declaredPublisher: SSP_PUBLISHER,
      selfReferentialIdentity: true,
      selfCanonical: true,
      legalEntityDeclared: false,
    },
    publishedAt,
    publisherName: SSP_PUBLISHER,
    organizerName: SSP_PUBLISHER,
    pageKind: "program_page",
    httpStatus: 200,
    contentType: "application/json",
    extractClaims: false,
  };
  return { candidate, page, publishedAt, modifiedAt, retrievedAt: now };
}

export class SspAdapter implements SourceAdapter {
  readonly key = SSP_SOURCE.key;
  readonly definition = SSP_SOURCE;
  private readonly robotsImpl: typeof fetchSspRobots;
  private readonly apiImpl: typeof fetchSspApi;
  private readonly now: () => Date;
  private cached: SspSnapshot | null = null;
  private loadedAt: Date | null = null;

  constructor(deps: { fetchRobots?: typeof fetchSspRobots; fetchApi?: typeof fetchSspApi; now?: () => Date } = {}) {
    this.robotsImpl = deps.fetchRobots ?? fetchSspRobots;
    this.apiImpl = deps.fetchApi ?? fetchSspApi;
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

  private snapshotIsCurrent(): boolean {
    if (!this.loadedAt) return false;
    const age = this.now().getTime() - this.loadedAt.getTime();
    return Number.isFinite(age) && age >= 0 && age <= SSP_CACHE_MS;
  }

  private async loadSnapshot(): Promise<SspSnapshot> {
    const robots = await this.robotsImpl(SSP_ROBOTS_URL, { timeoutMs: this.definition.timeoutMs });
    assertSspRobotsAllowed(robots.text);
    const response = await this.apiImpl(SSP_API_URL, { timeoutMs: this.definition.timeoutMs });
    const snapshot = mapSspPayload(response.payload, this.now());
    snapshot.page.httpStatus = response.httpStatus;
    snapshot.page.contentType = response.contentType;
    this.cached = snapshot;
    this.loadedAt = this.now();
    return snapshot;
  }

  async search(_input: SourceSearchInput): Promise<SourceCandidate[]> {
    throw new SourceAdapterError("unsupported", "The SSP adapter reads only its fixed official API endpoint.");
  }

  async discover(): Promise<SourceCandidate[]> {
    return [(await this.loadSnapshot()).candidate];
  }

  async fetch(url: string): Promise<SourcePageView> {
    const canonicalUrl = canonicalSspUrl(url);
    if (!canonicalUrl) throw new SourceAdapterError("invalid_url", "Only the exact official SSP program page is supported.");
    const snapshot = this.cached && this.snapshotIsCurrent() ? this.cached : await this.loadSnapshot();
    if (snapshot.candidate.url !== canonicalUrl) {
      throw new SourceAdapterError("unsupported", "The SSP API no longer identifies the approved program page.");
    }
    return snapshot.page;
  }

  normalize(raw: unknown): SourceCandidate[] {
    try {
      return [mapSspPayload(raw).candidate];
    } catch {
      return [];
    }
  }
}
