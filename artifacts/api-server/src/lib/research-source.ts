import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { lookup as lookupPromise } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { isIP } from "node:net";
import { request as httpsRequest } from "node:https";
import { Buffer } from "node:buffer";
import { extractPagePublicationSignals, extractPageStructuredData } from "./sources/page-metadata.ts";
import type { PagePublicationSignals } from "./provenance/publication.ts";
import type { SourceFetchOptions, SourcePageValidators } from "./sources/types.ts";

export type SearchResult = {
  title: string;
  url: string;
  snippet: string;
  domain: string;
};

export type TavilyExtractedPage = {
  finalUrl: string;
  title: string;
  domain: string;
  textContent: string;
  links: SourcePageLink[];
  publishedAt: Date | null;
  publisherName: string | null;
};

export type TavilyExtractResponse = {
  results: TavilyExtractedPage[];
  httpStatus: number;
  resultCount: number;
  failedResults: Array<{ url: string; error: string }>;
};

export type SourcePageLink = {
  title: string;
  url: string;
  domain: string;
};

export type ReadableSourcePage = {
  finalUrl: string;
  title: string;
  domain: string;
  retrievedAt: Date;
  textContent: string;
  links: SourcePageLink[];
  /** What the fetched page declares about its own publication, read from its markup. */
  publication?: PagePublicationSignals | null;
  /** Valid JSON-LD declarations parsed from the fetched markup. */
  structuredData?: unknown;
  httpStatus?: number | null;
  contentType?: string | null;
  etag?: string | null;
  lastModified?: string | null;
  notModified?: boolean;
};

export class ResearchProviderError extends Error {
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(message: string, status?: number, retryAfterMs?: number) {
    super(message);
    this.name = "ResearchProviderError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export class SourcePageError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = "SourcePageError";
    this.status = status;
  }
}

export const MAX_RESULTS = 5;
export const MAX_PAGE_BYTES = 1_000_000;
export const MAX_PROVIDER_BYTES = 1_000_000;
export const REQUEST_TIMEOUT_MS = 8_000;
export const MAX_REDIRECTS = 3;
const MAX_READABLE_TEXT_CHARS = 60_000;
const MAX_EXTRACT_URLS = 5;
const MAX_MAP_RESULTS = 20;
const TAVILY_SEARCH_URL = "https://api.tavily.com/search";
const TAVILY_EXTRACT_URL = "https://api.tavily.com/extract";
const TAVILY_MAP_URL = "https://api.tavily.com/map";

/** `<title>` values that name the machine-check page served instead of the resource. */
const CHALLENGE_TITLES = new Set([
  "client challenge",
  "just a moment",
  "one moment please",
  "pardon our interruption",
  "attention required",
  "verify you are human",
  "verifying you are human",
  "are you a robot",
  "checking your browser",
]);

/** Sentences only an interstitial can open a document with. */
const CHALLENGE_OPENING =
  /^(?:a required part of this site couldn.t load|please enable javascript|enable javascript and cookies|this site requires javascript|we.?re checking your browser|verifying you are human|checking your browser before accessing|before continuing.{0,40}you.?re (?:a )?human)/i;

const MAX_CHALLENGE_PAGE_TEXT_CHARS = 2_000;

function ipv4Number(address: string): bigint | null {
  const parts = address.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const octets = parts.map(Number);
  if (octets.some((octet) => octet < 0 || octet > 255)) return null;
  return octets.reduce((value, octet) => (value << 8n) | BigInt(octet), 0n);
}

function ipv6Groups(address: string): number[] | null {
  let normalized = address.toLowerCase().split("%")[0] ?? "";
  if (normalized.includes(".")) {
    const separator = normalized.lastIndexOf(":");
    const ipv4 = ipv4Number(normalized.slice(separator + 1));
    if (separator < 0 || ipv4 == null) return null;
    const high = Number((ipv4 >> 16n) & 0xffffn).toString(16);
    const low = Number(ipv4 & 0xffffn).toString(16);
    normalized = `${normalized.slice(0, separator + 1)}${high}:${low}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right].map((part) => Number.parseInt(part, 16));
  if (groups.length !== 8 || groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) return null;
  return groups;
}

function ipv6Number(groups: number[]): bigint {
  return groups.reduce((value, group) => (value << 16n) | BigInt(group), 0n);
}

function inIpv6Range(groups: number[], network: string, prefix: number): boolean {
  const networkGroups = ipv6Groups(network);
  if (!networkGroups) return false;
  const shift = 128n - BigInt(prefix);
  return ipv6Number(groups) >> shift === ipv6Number(networkGroups) >> shift;
}

function isNonPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4Number(address);
    if (value == null) return true;
    const ranges: Array<[string, number]> = [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.0.2.0", 24],
      ["192.88.99.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["198.51.100.0", 24],
      ["203.0.113.0", 24],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ];
    return ranges.some(([network, prefix]) => {
      const networkValue = ipv4Number(network);
      if (networkValue == null) return true;
      const shift = 32n - BigInt(prefix);
      return value >> shift === networkValue >> shift;
    });
  }

  if (family === 6) {
    const groups = ipv6Groups(address);
    if (!groups) return true;
    const mappedIpv4 = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
    if (mappedIpv4) {
      const mapped = `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
      return isNonPublicAddress(mapped);
    }
    const globalUnicast = inIpv6Range(groups, "2000::", 3);
    const specialPurpose =
      inIpv6Range(groups, "2001::", 23) ||
      inIpv6Range(groups, "2001:db8::", 32) ||
      inIpv6Range(groups, "2002::", 16);
    return !globalUnicast || specialPurpose;
  }
  return true;
}

export function safeHttpUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SourcePageError("Source URL is invalid.");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SourcePageError("Only HTTP and HTTPS source URLs are allowed.");
  }
  if (url.username || url.password) {
    throw new SourcePageError("Source URLs containing credentials are not allowed.");
  }
  if (url.port && url.port !== "80" && url.port !== "443") {
    throw new SourcePageError("Source URLs on non-standard ports are not allowed.");
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    (isIP(hostname) !== 0 && isNonPublicAddress(hostname))
  ) {
    throw new SourcePageError("Private and local source addresses are not allowed.");
  }
  return url;
}

async function resolvePublicAddresses(hostname: string): Promise<LookupAddress[]> {
  const normalized = hostname.replace(/^\[|\]$/g, "");
  try {
    const family = isIP(normalized);
    const addresses = family
      ? [{ address: normalized, family }]
      : await lookupPromise(normalized, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => isNonPublicAddress(address))) {
      throw new SourcePageError("Private and local source addresses are not allowed.");
    }
    return addresses;
  } catch (error) {
    if (error instanceof SourcePageError) throw error;
    throw new SourcePageError("Source host could not be resolved.");
  }
}

export function normalizeSourcePageValidators(value: SourcePageValidators | null | undefined): {
  etag: string | null;
  lastModified: string | null;
} {
  const rawEtag = typeof value?.etag === "string" ? value.etag.trim() : "";
  const etag = rawEtag.length <= 512 && /^(?:W\/)?"[^"\u0000-\u001f\u007f]*"$/.test(rawEtag)
    ? rawEtag
    : null;
  const rawLastModified = typeof value?.lastModified === "string" ? value.lastModified.trim() : "";
  const lastModified = rawLastModified.length <= 128 && Number.isFinite(Date.parse(rawLastModified))
    ? rawLastModified
    : null;
  return { etag, lastModified };
}

type PageTransportResponse = {
  statusCode: number;
  headers: import("node:http").IncomingHttpHeaders;
  body: Buffer;
};

type PageTransport = (
  url: URL,
  addresses: LookupAddress[],
  timeoutMs: number,
  maxBytes: number,
  validators?: SourcePageValidators,
) => Promise<PageTransportResponse>;

function requestPinnedPage(
  url: URL,
  addresses: LookupAddress[],
  timeoutMs: number,
  maxBytes: number,
  validators?: SourcePageValidators,
): Promise<PageTransportResponse> {
  return new Promise((resolve, reject) => {
    const lookup = ((hostname: string, options: { all?: boolean }, callback: (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void) => {
      if (hostname.toLowerCase() !== url.hostname.toLowerCase()) {
        callback(Object.assign(new Error("Unexpected source hostname."), { code: "EHOSTUNREACH" }), "", 0);
        return;
      }
      if (options.all) {
        callback(null, addresses);
        return;
      }
      const address = addresses[0];
      if (!address) {
        callback(Object.assign(new Error("No validated source address."), { code: "EHOSTUNREACH" }), "", 0);
        return;
      }
      callback(null, address.address, address.family);
    }) as typeof dnsLookup;
    const normalizedValidators = normalizeSourcePageValidators(validators);
    const headers: Record<string, string> = { "user-agent": "OpportunityAI research bot; source retrieval only" };
    if (normalizedValidators.etag) headers["if-none-match"] = normalizedValidators.etag;
    if (normalizedValidators.lastModified) headers["if-modified-since"] = normalizedValidators.lastModified;
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(
      url,
      {
        method: "GET",
        headers,
        lookup,
      },
      (response) => {
        let settled = false;
        const chunks: Buffer[] = [];
        let receivedBytes = 0;
        const finish = (error?: SourcePageError, value?: PageTransportResponse) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          response.removeAllListeners("data");
          if (error) {
            request.destroy();
            reject(error);
          } else if (value) {
            resolve(value);
          }
        };

        const contentLength = Number(response.headers["content-length"] ?? 0);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          finish(new SourcePageError("Source page exceeds the response-size limit."));
          return;
        }
        response.on("data", (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          receivedBytes += buffer.byteLength;
          if (receivedBytes > maxBytes) {
            finish(new SourcePageError("Source page exceeds the response-size limit."));
            return;
          }
          chunks.push(buffer);
        });
        response.on("error", () => finish(new SourcePageError("Source page response could not be read.")));
        response.on("end", () => {
          finish(undefined, {
            statusCode: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );

    const timer = setTimeout(() => {
      if (!request.destroyed) request.destroy(new Error("timeout"));
      reject(new SourcePageError("Source page request timed out."));
    }, timeoutMs);
    request.on("error", () => {
      clearTimeout(timer);
      reject(new SourcePageError("Source page request failed."));
    });
    request.end();
  });
}

type FetchReadablePageOptions = SourceFetchOptions & {
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  minTextLength?: number;
  allowedContentTypes?: readonly string[];
  beforeRequest?: (url: URL) => Promise<void>;
  resolveAddresses?: (hostname: string) => Promise<LookupAddress[]>;
  requestPage?: PageTransport;
};

function decodeHtmlEntities(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
    ndash: "–",
    mdash: "—",
    rsquo: "’",
    lsquo: "‘",
    rdquo: "”",
    ldquo: "“",
    hellip: "…",
  };
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, code: string) => {
    if (code[0] === "#") {
      const number = code[1]?.toLowerCase() === "x"
        ? Number.parseInt(code.slice(2), 16)
        : Number.parseInt(code.slice(1), 10);
      return Number.isInteger(number) && number > 0 && number <= 0x10ffff
        ? String.fromCodePoint(number)
        : " ";
    }
    return named[code.toLowerCase()] ?? " ";
  });
}

/**
 * Excluded container names are matched as whole `class`/`id` tokens, never as
 * substrings: `sidebar` must not delete a `has-sidebar` layout wrapper or a
 * `pre-sidebar` row that carries the program prose.
 */
const BOILERPLATE_TOKEN_PATTERN =
  /^(?:navigation|navbar|cookie|consent|breadcrumb|social-links|share-buttons|site-header|site-footer|sidebar|advertisement|cookie-banner)$/i;
const BOILERPLATE_CONTAINER_OPEN_PATTERN = /<(div|section|ul|ol)\b[^>]*>/gi;
const BOILERPLATE_TAG_PATTERN = /<(script|style|noscript|template|svg|canvas|iframe|nav|header|footer|aside|form)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const RELEVANT_LINK_PATTERN = /\b(?:program|opportunit|fellowship|internship|research|scholarship|summer|apply|application|eligib|students?|youth|high.school)\b/i;
const TRACKING_PARAMETER_PATTERN = /^(?:utm_.+|fbclid|gclid|mc_cid|mc_eid)$/i;

function attributeTokens(tag: string, name: string): string[] {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s">]+))`, "i"));
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").split(/\s+/).filter(Boolean);
}

type ElementRange = { contentStart: number; contentEnd: number; end: number };

/**
 * The content between an opening tag and the closing tag that actually belongs
 * to it. A non-greedy match stops at the first same-named close tag, which cuts
 * a page article short at a nested `</article>` and deletes a container at a
 * `</div>` inside it, so nested elements of the same name are counted instead.
 */
function findElementRange(html: string, tagName: string, contentStart: number): ElementRange | null {
  const pattern = new RegExp(`<(/?)${tagName}\\b[^>]*>`, "gi");
  pattern.lastIndex = contentStart;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(html))) {
    if (match[1] === "/") {
      depth -= 1;
      if (depth === 0) return { contentStart, contentEnd: match.index, end: match.index + match[0].length };
    } else if (!/\/\s*>$/.test(match[0])) {
      depth += 1;
    }
  }
  return null;
}

function findPrimaryElementContent(html: string, tagName: string): string | null {
  const open = new RegExp(`<${tagName}\\b[^>]*>`, "i").exec(html);
  if (!open) return null;
  const range = findElementRange(html, tagName, open.index + open[0].length);
  return range ? html.slice(range.contentStart, range.contentEnd) : null;
}

function stripBoilerplateContainers(html: string): string {
  const chunks: string[] = [];
  let cursor = 0;
  for (const match of html.matchAll(BOILERPLATE_CONTAINER_OPEN_PATTERN)) {
    const index = match.index ?? 0;
    if (index < cursor) continue;
    const tagName = match[1]!.toLowerCase();
    const tokens = [...attributeTokens(match[0], "class"), ...attributeTokens(match[0], "id")];
    if (!tokens.some((token) => BOILERPLATE_TOKEN_PATTERN.test(token))) continue;
    const range = findElementRange(html, tagName, index + match[0].length);
    if (!range) continue;
    chunks.push(html.slice(cursor, index));
    cursor = range.end;
  }
  chunks.push(html.slice(cursor));
  return chunks.join(" ");
}

function stripBoilerplateTags(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<head\b[^>]*>[\s\S]*?<\/head\s*>/gi, " ")
    .replace(BOILERPLATE_TAG_PATTERN, " ");
}

/**
 * Selection runs between the two boilerplate passes. Tag-level noise (scripts,
 * comments, markup-as-text) is removed first so it cannot confuse the selector;
 * container elements are removed only after selection, so a `sidebar`-like
 * wrapper around the whole document cannot delete the page's own content, and
 * `<main>` or the primary `<article>` is never a candidate.
 */
function getPrimaryContent(html: string): string {
  const main = findPrimaryElementContent(html, "main");
  if (main?.trim()) return main;
  const article = findPrimaryElementContent(html, "article");
  if (article?.trim()) return article;
  return html.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i)?.[1] ?? html;
}

function readableContent(html: string): string {
  return stripBoilerplateContainers(getPrimaryContent(stripBoilerplateTags(html)));
}

export function canonicalizeSourceUrl(value: string): string {
  const url = safeHttpUrl(value);
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_PARAMETER_PATTERN.test(key)) url.searchParams.delete(key);
  }
  url.searchParams.sort();
  if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString().replace(/\/$/, "");
}

export function extractRelevantPageLinks(html: string, baseUrl: string): SourcePageLink[] {
  return collectRelevantPageLinks(readableContent(html), baseUrl);
}

function collectRelevantPageLinks(primaryContent: string, baseUrl: string): SourcePageLink[] {
  const links: SourcePageLink[] = [];
  const seen = new Set<string>();
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;

  for (const match of primaryContent.matchAll(anchorPattern)) {
    const attributes = match[1] ?? "";
    const hrefMatch = attributes.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3];
    if (!rawHref) continue;

    const title = decodeHtmlEntities((match[2] ?? "").replace(/<[^>]*>/g, " "))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 240);
    try {
      const url = safeHttpUrl(new URL(decodeHtmlEntities(rawHref), baseUrl).toString());
      const canonical = canonicalizeSourceUrl(url.toString());
      if (seen.has(canonical) || !RELEVANT_LINK_PATTERN.test(`${title} ${url.pathname}`)) continue;
      seen.add(canonical);
      links.push({ title: title || url.pathname, url: url.toString(), domain: url.hostname });
      if (links.length >= 12) break;
    } catch {
      continue;
    }
  }
  return links;
}

export type SourceClassification =
  | "directory"
  | "secondary_source"
  | "program_candidate"
  | "search_result";

export function classifySourcePage(input: {
  title: string;
  url: string;
  text: string;
  relevantLinkCount: number;
  discoveredFromDirectory?: boolean;
}): SourceClassification {
  const titleAndUrl = `${input.title} ${input.url}`;
  const directorySignal = /\b(?:directory|opportunit(?:y|ies)|programs?|internships?|fellowships?)\b/i.test(titleAndUrl);
  if (directorySignal && input.relevantLinkCount >= 3) return "directory";
  if (/\b(?:blog|news|article|guide|ranking|ranked|top\s+\d+|best\s+(?:program|opportunit|internship|fellowship))\b/i.test(titleAndUrl)) {
    return "secondary_source";
  }
  if (input.discoveredFromDirectory) return "program_candidate";
  if (input.relevantLinkCount >= 4 && /\b(?:browse|search|find|explore)\b/i.test(input.text.slice(0, 1_000))) {
    return "directory";
  }
  return "search_result";
}

/**
 * A machine-check interstitial is not the page that was asked for, and the two
 * signals it leaves — a challenge `<title>` and a "enable javascript" sentence —
 * are the whole document. Recognition is deliberately narrow: the marker has to
 * name the entire title, or open the readable text, and the page has to carry
 * almost no content, so a real programme page that mentions a captcha in prose
 * is never refused. Nothing here attempts to answer the challenge.
 */
export function isInterstitialChallengePage(input: { title: string; textContent: string }): boolean {
  if (input.textContent.length > MAX_CHALLENGE_PAGE_TEXT_CHARS) return false;
  const title = (input.title.split("|")[0] ?? "").replace(/[!?.,:;]+$/, "").trim().toLowerCase();
  if (CHALLENGE_TITLES.has(title)) return true;
  return CHALLENGE_OPENING.test(input.textContent.trim());
}

export function selectEvidenceExcerpt(text: string, maxLength = 480): string {
  const sentences = text.match(/[^.!?]+[.!?]?/g) ?? [];
  const relevant = sentences.find((sentence) =>
    sentence.trim().length >= 40 && RELEVANT_LINK_PATTERN.test(sentence),
  );
  return (relevant ?? text).trim().slice(0, maxLength);
}

export function extractReadablePage(
  html: string,
  fallbackTitle: string,
  baseUrl = "https://example.org/",
): { title: string; textContent: string; links: SourcePageLink[]; structuredData: unknown } {
  const rawTitle = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1] ?? "";
  const title = decodeHtmlEntities(rawTitle.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim() || fallbackTitle;
  const primaryContent = readableContent(html);
  const textContent = decodeHtmlEntities(
    primaryContent
      .replace(/<(br|hr|\/p|\/div|\/li|\/h[1-6]|\/section|\/article|\/tr)\b[^>]*>/gi, "\n")
      .replace(/<[^>]*>/g, " "),
  )
    .replace(/\u00a0/g, " ")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_READABLE_TEXT_CHARS);
  return {
    title,
    textContent,
    links: collectRelevantPageLinks(primaryContent, baseUrl),
    structuredData: extractPageStructuredData(html),
  };
}

export async function fetchReadablePage(
  inputUrl: string,
  options: FetchReadablePageOptions = {},
): Promise<ReadableSourcePage> {
  const maxBytes = options.maxBytes ?? MAX_PAGE_BYTES;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  const resolveAddresses = options.resolveAddresses ?? resolvePublicAddresses;
  const requestPage = options.requestPage ?? requestPinnedPage;
  const validators = normalizeSourcePageValidators(options.validators);
  let currentUrl = safeHttpUrl(inputUrl);

  for (let redirectCount = 0; ; redirectCount += 1) {
    await options.beforeRequest?.(currentUrl);
    const addresses = await resolveAddresses(currentUrl.hostname);
    const response = await requestPage(
      currentUrl,
      addresses,
      timeoutMs,
      maxBytes,
      redirectCount === 0 ? validators : undefined,
    );
    if (response.body.byteLength > maxBytes) {
      throw new SourcePageError("Source page exceeds the response-size limit.");
    }
    if (response.statusCode === 304) {
      const previous = options.previousPage;
      if (
        redirectCount !== 0
        || (!validators.etag && !validators.lastModified)
        || !previous
        || previous.textContent.trim().length < 40
        || canonicalizeSourceUrl(previous.finalUrl) !== canonicalizeSourceUrl(currentUrl.toString())
      ) {
        throw new SourcePageError("Source page returned HTTP 304 without a matching reusable representation.", 304);
      }
      const received = normalizeSourcePageValidators({
        etag: response.headers.etag,
        lastModified: response.headers["last-modified"],
      });
      return {
        ...previous,
        finalUrl: currentUrl.toString(),
        domain: currentUrl.hostname,
        retrievedAt: new Date(),
        httpStatus: 304,
        contentType: String(response.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() || previous.contentType || null,
        etag: received.etag ?? previous.etag ?? validators.etag,
        lastModified: received.lastModified ?? previous.lastModified ?? validators.lastModified,
        notModified: true,
      };
    }
    const location = response.headers.location;
    if ([301, 302, 303, 307, 308].includes(response.statusCode) && location) {
      if (redirectCount >= maxRedirects) {
        throw new SourcePageError("Source page exceeded the redirect limit.", response.statusCode);
      }
      currentUrl = safeHttpUrl(new URL(location, currentUrl).toString());
      continue;
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new SourcePageError(`Source page returned HTTP ${response.statusCode}.`, response.statusCode);
    }

    const contentType = String(response.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (contentType && !["text/html", "application/xhtml+xml", "text/plain"].includes(contentType)) {
      throw new SourcePageError(`Source page returned unsupported content type ${contentType}.`);
    }
    if (contentType && options.allowedContentTypes && !options.allowedContentTypes.includes(contentType)) {
      throw new SourcePageError(`Source page returned unsupported content type ${contentType}.`);
    }
    const html = response.body.toString("utf8");
    const parsed = extractReadablePage(html, currentUrl.hostname, currentUrl.toString());
    if (parsed.textContent.length < (options.minTextLength ?? 40)) {
      throw new SourcePageError("Source page does not contain enough readable text.");
    }
    if (isInterstitialChallengePage(parsed)) {
      throw new SourcePageError("Source page is a machine-check interstitial.");
    }
    return {
      finalUrl: currentUrl.toString(),
      title: parsed.title,
      domain: currentUrl.hostname,
      retrievedAt: new Date(),
      textContent: parsed.textContent,
      links: parsed.links,
      structuredData: parsed.structuredData,
      publication: extractPagePublicationSignals({
        html,
        host: currentUrl.hostname,
        canonicalUrl: canonicalizeSourceUrl(currentUrl.toString()),
        now: new Date(),
      }),
      httpStatus: response.statusCode,
      contentType: contentType || null,
      ...normalizeSourcePageValidators({
        etag: response.headers.etag,
        lastModified: response.headers["last-modified"],
      }),
      notModified: false,
    };
  }
}

export function mapTavilyResults(payload: unknown, maxResults = MAX_RESULTS): SearchResult[] {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { results?: unknown }).results)) {
    throw new ResearchProviderError("Tavily returned an invalid search response.");
  }
  const limit = Number.isFinite(maxResults) ? Math.max(1, Math.min(MAX_RESULTS, Math.floor(maxResults))) : MAX_RESULTS;
  const results: SearchResult[] = [];
  for (const item of (payload as { results: unknown[] }).results) {
    if (!item || typeof item !== "object") continue;
    const result = item as { title?: unknown; url?: unknown; content?: unknown };
    if (typeof result.title !== "string" || !result.title.trim() || typeof result.url !== "string") continue;
    try {
      const url = safeHttpUrl(result.url);
      results.push({
        title: result.title.trim().slice(0, 500),
        url: url.toString(),
        snippet: typeof result.content === "string" ? result.content.trim().slice(0, 2_000) : "",
        domain: url.hostname,
      });
    } catch {
      continue;
    }
    if (results.length >= limit) break;
  }
  return results;
}

async function readLimitedResponse(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new ResearchProviderError("Tavily response exceeds the response-size limit.");
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let receivedBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    receivedBytes += value.byteLength;
    if (receivedBytes > maxBytes) {
      await reader.cancel();
      throw new ResearchProviderError("Tavily response exceeds the response-size limit.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

type TavilyRequestOptions = {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

export type TavilySearchOptions = TavilyRequestOptions & {
  maxResults?: number;
  includeDomains?: string[];
  excludeDomains?: string[];
};

export type TavilyMapOptions = TavilyRequestOptions & {
  instructions?: string;
  query?: string;
  includeDomains?: string[];
  limit?: number;
};

export type TavilyExtractOptions = TavilyRequestOptions & {
  resolveAddresses?: (hostname: string) => Promise<LookupAddress[]>;
};

function retryAfterFromHeader(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, Math.round(seconds * 1_000));
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) return Math.max(0, Math.min(30_000, timestamp - Date.now()));
  return undefined;
}

function normalizedDomains(values: string[] | undefined): string[] {
  return [...new Set((values ?? [])
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim().toLowerCase().replace(/^\./, ""))
    .filter((value) => /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value)))]
    .slice(0, 10);
}

async function postTavily(
  endpoint: string,
  body: Record<string, unknown>,
  options: TavilyRequestOptions,
): Promise<{ payload: unknown; httpStatus: number }> {
  const apiKey = options.apiKey ?? process.env.TAVILY_API_KEY;
  if (!apiKey?.trim()) {
    throw new ResearchProviderError("TAVILY_API_KEY is not configured.");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const requestedTimeout = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(requestedTimeout) ? Math.max(1, Math.min(60_000, requestedTimeout)) : REQUEST_TIMEOUT_MS;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        authorization: `Bearer ${apiKey.trim()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ResearchProviderError(
        `Tavily returned HTTP ${response.status}.`,
        response.status,
        retryAfterFromHeader(response.headers.get("retry-after")),
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(await readLimitedResponse(response, MAX_PROVIDER_BYTES));
    } catch (error) {
      if (error instanceof ResearchProviderError) throw error;
      throw new ResearchProviderError("Tavily returned invalid JSON.");
    }
    return { payload, httpStatus: response.status };
  } catch (error) {
    if (error instanceof ResearchProviderError) throw error;
    if (controller.signal.aborted) {
      throw new ResearchProviderError("Tavily request timed out.");
    }
    throw new ResearchProviderError("Tavily request failed due to a network error.");
  } finally {
    clearTimeout(timeout);
  }
}

function rawResultCount(payload: unknown): number {
  return payload && typeof payload === "object" && "results" in payload && Array.isArray(payload.results)
    ? payload.results.length
    : 0;
}

export async function searchTavily(
  query: string,
  options: TavilySearchOptions = {},
): Promise<{ results: SearchResult[]; httpStatus: number; resultCount: number }> {
  const trimmed = query.replace(/\s+/g, " ").trim().slice(0, 1_000);
  if (!trimmed) throw new ResearchProviderError("Tavily search query is empty.");
  const maxResults = Number.isFinite(options.maxResults)
    ? Math.max(1, Math.min(MAX_RESULTS, Math.floor(options.maxResults!)))
    : MAX_RESULTS;
  const includeDomains = normalizedDomains(options.includeDomains);
  const excludeDomains = normalizedDomains(options.excludeDomains);
  const { payload, httpStatus } = await postTavily(TAVILY_SEARCH_URL, {
    query: trimmed,
    max_results: maxResults,
    search_depth: "basic",
    include_answer: false,
    include_raw_content: false,
    ...(includeDomains.length ? { include_domains: includeDomains } : {}),
    ...(excludeDomains.length ? { exclude_domains: excludeDomains } : {}),
  }, options);
  return { results: mapTavilyResults(payload, maxResults), httpStatus, resultCount: rawResultCount(payload) };
}

function titleFromUrl(value: string): string {
  const segment = new URL(value).pathname.split("/").filter(Boolean).at(-1) ?? "Catalog page";
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Keep the encoded path segment when it is not valid UTF-8.
  }
  return decoded.replace(/\.(?:html?|php)$/i, "").replace(/[-_]+/g, " ").trim().slice(0, 500) || "Catalog page";
}

export async function mapTavily(
  url: string,
  options: TavilyMapOptions = {},
): Promise<{ results: SearchResult[]; httpStatus: number; resultCount: number }> {
  const safeUrl = safeHttpUrl(url).toString();
  const requestedLimit = Number.isFinite(options.limit) ? Math.floor(options.limit!) : 10;
  const limit = Math.max(1, Math.min(MAX_MAP_RESULTS, requestedLimit));
  const includeDomains = normalizedDomains(options.includeDomains);
  const instructions = typeof options.instructions === "string"
    ? options.instructions.replace(/\s+/g, " ").trim().slice(0, 500)
    : typeof options.query === "string"
      ? options.query.replace(/\s+/g, " ").trim().slice(0, 500)
      : "";
  const { payload, httpStatus } = await postTavily(TAVILY_MAP_URL, {
    url: safeUrl,
    ...(instructions ? { instructions } : {}),
    max_depth: 1,
    max_breadth: limit,
    limit,
    ...(includeDomains.length ? { select_domains: includeDomains } : {}),
    allow_external: false,
    include_images: false,
    extract_depth: "basic",
    format: "markdown",
  }, options);
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { results?: unknown }).results)) {
    throw new ResearchProviderError("Tavily returned an invalid map response.");
  }
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  for (const item of (payload as { results: unknown[] }).results) {
    if (!item || typeof item !== "object") continue;
    const mapped = item as { url?: unknown; title?: unknown; description?: unknown; content?: unknown };
    if (typeof mapped.url !== "string") continue;
    try {
      const resultUrl = safeHttpUrl(mapped.url).toString();
      const canonical = canonicalizeSourceUrl(resultUrl);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      results.push({
        title: typeof mapped.title === "string" && mapped.title.trim()
          ? mapped.title.trim().slice(0, 500)
          : titleFromUrl(resultUrl),
        url: resultUrl,
        snippet: typeof mapped.description === "string"
          ? mapped.description.trim().slice(0, 2_000)
          : typeof mapped.content === "string" ? mapped.content.trim().slice(0, 2_000) : "",
        domain: new URL(resultUrl).hostname,
      });
    } catch {
      continue;
    }
    if (results.length >= limit) break;
  }
  return { results, httpStatus, resultCount: rawResultCount(payload) };
}

function extractMarkdownLinks(markdown: string, baseUrl: string): SourcePageLink[] {
  const links: SourcePageLink[] = [];
  const seen = new Set<string>();
  for (const match of markdown.matchAll(/\[([^\]]{1,240})\]\((https?:\/\/[^\s)]+)\)/gi)) {
    try {
      const url = safeHttpUrl(match[2]!);
      const canonical = canonicalizeSourceUrl(url.toString());
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      links.push({ title: match[1]!.replace(/\s+/g, " ").trim() || titleFromUrl(url.toString()), url: url.toString(), domain: url.hostname });
    } catch {
      continue;
    }
    if (links.length >= 12) break;
  }
  return links;
}

function validDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function mapTavilyExtractResults(payload: unknown, requestedUrls: string[]): TavilyExtractedPage[] {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { results?: unknown }).results)) {
    throw new ResearchProviderError("Tavily returned an invalid extract response.");
  }
  const requested = new Set(requestedUrls.map((url) => canonicalizeSourceUrl(url)));
  const pages: TavilyExtractedPage[] = [];
  for (const item of (payload as { results: unknown[] }).results) {
    if (!item || typeof item !== "object") continue;
    const result = item as Record<string, unknown>;
    if (typeof result.url !== "string") continue;
    try {
      const finalUrl = safeHttpUrl(result.url).toString();
      if (!requested.has(canonicalizeSourceUrl(finalUrl))) continue;
      const textContent = [result.raw_content, result.markdown, result.content]
        .find((value): value is string => typeof value === "string" && value.trim().length > 0)
        ?.trim().slice(0, MAX_READABLE_TEXT_CHARS) ?? "";
      if (!textContent) continue;
      const publisher = [result.publisher, result.publisher_name, result.site_name]
        .find((value): value is string => typeof value === "string" && value.trim().length > 0)
        ?.trim().slice(0, 300) ?? null;
      pages.push({
        finalUrl,
        title: typeof result.title === "string" && result.title.trim()
          ? result.title.trim().slice(0, 500)
          : titleFromUrl(finalUrl),
        domain: new URL(finalUrl).hostname,
        textContent,
        links: extractMarkdownLinks(textContent, finalUrl),
        publishedAt: validDate(result.published_date ?? result.publishedAt),
        publisherName: publisher,
      });
    } catch {
      continue;
    }
    if (pages.length >= MAX_EXTRACT_URLS) break;
  }
  return pages;
}

export async function extractTavily(
  urls: string | string[],
  options: TavilyExtractOptions = {},
): Promise<TavilyExtractResponse> {
  const requestedUrls = [...new Map((Array.isArray(urls) ? urls : [urls])
    .filter((value): value is string => typeof value === "string")
    .map((value) => [canonicalizeSourceUrl(value), safeHttpUrl(value).toString()] as const))
    .values()];
  const boundedUrls = requestedUrls.slice(0, MAX_EXTRACT_URLS);
  if (!boundedUrls.length) throw new ResearchProviderError("Tavily extract requires at least one valid URL.");
  const resolveAddresses = options.resolveAddresses ?? (options.fetchImpl ? null : resolvePublicAddresses);
  if (resolveAddresses) {
    for (const url of boundedUrls) {
      await resolveAddresses(new URL(url).hostname);
    }
  }
  const { payload, httpStatus } = await postTavily(TAVILY_EXTRACT_URL, {
    urls: boundedUrls,
    format: "markdown",
    extract_depth: "basic",
    include_images: false,
  }, options);
  const results = mapTavilyExtractResults(payload, boundedUrls);
  const failed = payload && typeof payload === "object" && Array.isArray((payload as { failed_results?: unknown }).failed_results)
    ? (payload as { failed_results: unknown[] }).failed_results.flatMap((item) => {
      if (!item || typeof item !== "object" || typeof (item as { url?: unknown }).url !== "string") return [];
      try {
        return [{ url: safeHttpUrl((item as { url: string }).url).toString(), error: "Extraction failed." }];
      } catch {
        return [];
      }
    })
    : [];
  return { results, httpStatus, resultCount: rawResultCount(payload), failedResults: failed };
}
