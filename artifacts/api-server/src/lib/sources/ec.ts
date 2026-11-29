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

export const EC_FEED_URL = "https://ec.europa.eu/info/funding-tenders/opportunities/data/referenceData/grantTenders-rss.xml";
export const EC_MAX_RESPONSE_BYTES = MAX_PROVIDER_BYTES;
// The feed promises "recently published"; seven UTC days is a conservative reading, not proof of an open call.
export const EC_FRESHNESS_DAYS = 7;

const EC_ORIGIN = "https://ec.europa.eu";
const EC_TOPIC_PATH = "/info/funding-tenders/opportunities/portal/screen/opportunities/topic-search";
const EC_ATTRIBUTION = "European Union";
const EC_PROCESSOR = "OpportunityAI";
const EC_LICENSE_URL = "https://creativecommons.org/licenses/by/4.0/";
const DAY_MS = 86_400_000;
const MAX_XML_DEPTH = 32;
const MAX_XML_ELEMENTS = 2_000;
const XML_NAME = /^[A-Za-z_][A-Za-z0-9_.:-]*$/;
// Official NSF RSS uses these two HTML entities; decoding stays a finite allowlist.
const XML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0", rsquo: "\u2019" };

export const EC_SOURCE: SourceDefinition = {
  key: "ec",
  name: "European Commission Funding & Tenders",
  sourceType: "catalog",
  baseUrl: "https://ec.europa.eu/info/funding-tenders/opportunities",
  adapterKey: "ec",
  enabled: true,
  capabilities: { search: true, fetch: true, rss: true, structured_data: true, api: false, pagination: false },
  rateLimit: { requestsPerMinute: 30 },
  timeoutMs: REQUEST_TIMEOUT_MS,
  termsStatus: "allowed",
  contentTermsStatus: "allowed",
};

type XmlElement = {
  name: string;
  attributes: Record<string, string>;
  content: Array<XmlElement | string>;
};

export type EcFeedItem = Record<string, string[]>;
export type EcFeedSnapshot = { xml: string; contentType: string; httpStatus: number };

type MappedEcItem = {
  candidate: SourceCandidate;
  item: EcFeedItem;
  canonicalUrl: string;
  publishedAt: Date;
};

function invalidXml(message = "The EC feed returned invalid XML."): SourceAdapterError {
  return new SourceAdapterError("parse_error", message);
}

function isXmlCodePoint(codePoint: number): boolean {
  return codePoint === 0x9 || codePoint === 0xa || codePoint === 0xd ||
    (codePoint >= 0x20 && codePoint <= 0xd7ff) ||
    (codePoint >= 0xe000 && codePoint <= 0xfffd) ||
    (codePoint >= 0x10000 && codePoint <= 0x10ffff);
}

function assertXmlCharacters(value: string): void {
  for (const character of value) {
    if (!isXmlCodePoint(character.codePointAt(0)!)) throw invalidXml();
  }
}

function decodeXmlEntities(value: string): string {
  let result = "";
  let cursor = 0;
  while (true) {
    const amp = value.indexOf("&", cursor);
    if (amp < 0) return result + value.slice(cursor);
    result += value.slice(cursor, amp);
    const end = value.indexOf(";", amp + 1);
    if (end < 0) throw invalidXml();
    const entity = value.slice(amp + 1, end);
    if (Object.hasOwn(XML_ENTITIES, entity)) {
      result += XML_ENTITIES[entity];
    } else {
      const numeric = /^#(?:([0-9]+)|x([0-9a-fA-F]+))$/.exec(entity);
      if (!numeric) throw invalidXml("The EC feed contains an unsupported XML entity.");
      const codePoint = Number.parseInt(numeric[1] ?? numeric[2]!, numeric[1] ? 10 : 16);
      if (!isXmlCodePoint(codePoint)) throw invalidXml();
      result += String.fromCodePoint(codePoint);
    }
    cursor = end + 1;
  }
}

function readOpeningTag(xml: string, start: number): { element: XmlElement; end: number; selfClosing: boolean } {
  let quote = "";
  let end = -1;
  for (let index = start + 1; index < xml.length; index += 1) {
    const character = xml[index]!;
    if (quote) {
      if (character === quote) quote = "";
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      end = index;
      break;
    } else if (character === "<") {
      throw invalidXml();
    }
  }
  if (end < 0) throw invalidXml();
  const raw = xml.slice(start + 1, end);
  const selfClosing = /\/\s*$/.test(raw);
  const body = (selfClosing ? raw.replace(/\/\s*$/, "") : raw).trimEnd();
  const name = /^[A-Za-z_][A-Za-z0-9_.:-]*/.exec(body)?.[0];
  if (!name || !XML_NAME.test(name) || (body.length > name.length && !/\s/.test(body[name.length]!))) {
    throw invalidXml();
  }
  const attributes: Record<string, string> = {};
  let cursor = name.length;
  while (cursor < body.length) {
    while (cursor < body.length && /\s/.test(body[cursor]!)) cursor += 1;
    if (cursor >= body.length) break;
    const attributeStart = cursor;
    while (cursor < body.length && !/[\s=]/.test(body[cursor]!)) cursor += 1;
    const attributeName = body.slice(attributeStart, cursor);
    if (!XML_NAME.test(attributeName) || Object.hasOwn(attributes, attributeName)) throw invalidXml();
    while (cursor < body.length && /\s/.test(body[cursor]!)) cursor += 1;
    if (body[cursor] !== "=") throw invalidXml();
    cursor += 1;
    while (cursor < body.length && /\s/.test(body[cursor]!)) cursor += 1;
    const delimiter = body[cursor];
    if (delimiter !== '"' && delimiter !== "'") throw invalidXml();
    cursor += 1;
    const valueStart = cursor;
    while (cursor < body.length && body[cursor] !== delimiter) cursor += 1;
    if (cursor >= body.length) throw invalidXml();
    const value = body.slice(valueStart, cursor);
    if (value.includes("<")) throw invalidXml();
    attributes[attributeName] = decodeXmlEntities(value);
    cursor += 1;
    if (cursor < body.length && !/\s/.test(body[cursor]!)) throw invalidXml();
  }
  return { element: { name, attributes, content: [] }, end: end + 1, selfClosing };
}

function isXmlDeclaration(value: string): boolean {
  const match = /^<\?xml\s+version\s*=\s*(["'])1\.0\1(?:\s+encoding\s*=\s*(["'])([A-Za-z][A-Za-z0-9._-]*)\2)?(?:\s+standalone\s*=\s*(["'])(?:yes|no)\3)?\s*\?>$/.exec(value);
  return Boolean(match && (!match[3] || /^utf-?8$/i.test(match[3])));
}

function elementText(element: XmlElement): string {
  return element.content.map((part) => typeof part === "string" ? part : elementText(part)).join("");
}

export function parseEcFeed(xml: string): EcFeedItem[] {
  assertXmlCharacters(xml);
  const document: XmlElement = { name: "", attributes: {}, content: [] };
  const stack: XmlElement[] = [document];
  let cursor = 0;
  let rootSeen = false;
  let rootClosed = false;
  let declarationSeen = false;
  let elementCount = 0;
  while (cursor < xml.length) {
    if (xml[cursor] !== "<") {
      const next = xml.indexOf("<", cursor);
      const end = next < 0 ? xml.length : next;
      const text = xml.slice(cursor, end);
      if (stack.length === 1) {
        if (text.trim()) throw invalidXml();
      } else {
        stack[stack.length - 1]!.content.push(decodeXmlEntities(text));
      }
      cursor = end;
      continue;
    }
    if (xml.startsWith("<!--", cursor)) {
      const end = xml.indexOf("-->", cursor + 4);
      if (end < 0) throw invalidXml();
      const comment = xml.slice(cursor + 4, end);
      if (comment.includes("--") || comment.endsWith("-")) throw invalidXml();
      cursor = end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", cursor)) {
      if (stack.length === 1) throw invalidXml();
      const end = xml.indexOf("]]>", cursor + 9);
      if (end < 0) throw invalidXml();
      stack[stack.length - 1]!.content.push(xml.slice(cursor + 9, end));
      cursor = end + 3;
      continue;
    }
    if (xml.startsWith("<?", cursor)) {
      const end = xml.indexOf("?>", cursor + 2);
      if (end < 0) throw invalidXml();
      const declaration = xml.slice(cursor, end + 2);
      if (declarationSeen || cursor !== 0 || !isXmlDeclaration(declaration)) throw invalidXml();
      declarationSeen = true;
      cursor = end + 2;
      continue;
    }
    if (xml.startsWith("<!", cursor)) throw invalidXml("The EC feed contains a forbidden XML declaration.");
    if (xml.startsWith("</", cursor)) {
      const close = /^<\/([A-Za-z_][A-Za-z0-9_.:-]*)\s*>/.exec(xml.slice(cursor));
      if (!close || stack.length === 1 || stack[stack.length - 1]!.name !== close[1]) throw invalidXml();
      stack.pop();
      if (stack.length === 1) rootClosed = true;
      cursor += close[0].length;
      continue;
    }
    if (rootClosed) throw invalidXml();
    const opening = readOpeningTag(xml, cursor);
    elementCount += 1;
    if (elementCount > MAX_XML_ELEMENTS || stack.length > MAX_XML_DEPTH) throw invalidXml();
    stack[stack.length - 1]!.content.push(opening.element);
    if (stack.length === 1) {
      if (rootSeen) throw invalidXml();
      rootSeen = true;
    }
    if (!opening.selfClosing) stack.push(opening.element);
    cursor = opening.end;
  }
  const root = document.content.find((part): part is XmlElement => typeof part !== "string");
  if (stack.length !== 1 || !rootSeen || !root || root.name !== "rss") throw invalidXml();
  const channels = root.content.filter((part): part is XmlElement => typeof part !== "string" && part.name === "channel");
  const channel = channels[0];
  if (channels.length !== 1 || !channel) throw invalidXml("The EC feed does not have the expected RSS channel.");
  return channel.content
    .filter((part): part is XmlElement => typeof part !== "string" && part.name === "item")
    .map((item) => {
      const fields: EcFeedItem = {};
      for (const field of item.content) {
        if (typeof field === "string") continue;
        (fields[field.name] ??= []).push(elementText(field).trim());
      }
      return fields;
    });
}

function fieldValues(item: EcFeedItem, name: string): string[] {
  return item[name] ?? [];
}

function singleField(item: EcFeedItem, name: string): string {
  const values = fieldValues(item, name);
  return values.length === 1 ? values[0]!.trim() : "";
}

function compact(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function officialEcUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    const separator = url.pathname.indexOf(";");
    if (url.protocol !== "https:" || url.origin !== EC_ORIGIN || url.username || url.password ||
      (url.port !== "" && url.port !== "443") || separator < 0 || url.pathname.slice(0, separator) !== EC_TOPIC_PATH) return null;
    const parameters = new URLSearchParams(url.pathname.slice(separator + 1).replaceAll(";", "&"));
    const programCodes = parameters.getAll("programCode");
    const callCodes = parameters.getAll("callCode");
    const codePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{2,100}$/;
    if ([...parameters.keys()].length !== 2 || programCodes.length !== 1 || callCodes.length !== 1 ||
      !codePattern.test(programCodes[0]!) || !codePattern.test(callCodes[0]!)) return null;
    return url;
  } catch {
    return null;
  }
}

function canonicalEcUrl(value: string): string | null {
  if (!officialEcUrl(value)) return null;
  try {
    return canonicalizeSourceUrl(value);
  } catch {
    return null;
  }
}

function parseIsoPublication(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisecond = Number((match[7] ?? "").padEnd(3, "0"));
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
  const expected = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.${String(millisecond).padStart(3, "0")}Z`;
  return !Number.isNaN(date.getTime()) && date.toISOString() === expected ? date : null;
}

function parseRssPublication(value: string): Date | null {
  const match = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/.exec(value);
  if (!match) return null;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(Date.UTC(Number(match[4]), months.indexOf(match[3]!), Number(match[2]))).getUTCDay()];
  const date = new Date(`${match[4]}-${String(months.indexOf(match[3]!) + 1).padStart(2, "0")}-${match[2]}T${match[5]}:${match[6]}:${match[7]}.000Z`);
  return weekday === match[1] && !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === `${match[4]}-${String(months.indexOf(match[3]!) + 1).padStart(2, "0")}-${match[2]}T${match[5]}:${match[6]}:${match[7]}` ? date : null;
}

function publicationDate(item: EcFeedItem): Date | null {
  const rssValues = fieldValues(item, "pubDate");
  const isoValues = fieldValues(item, "dc:date");
  if (rssValues.length > 1 || isoValues.length > 1) return null;
  const rssText = rssValues[0]?.trim() ?? "";
  const isoText = isoValues[0]?.trim() ?? "";
  if (!rssText && !isoText) return null;
  const rssDate = rssText ? parseRssPublication(rssText) : null;
  const isoDate = isoText ? parseIsoPublication(isoText) : null;
  if ((rssText && !rssDate) || (isoText && !isoDate) || (rssDate && isoDate && rssDate.getTime() !== isoDate.getTime())) return null;
  return rssDate ?? isoDate;
}

function itemReuseAllowed(item: EcFeedItem): boolean {
  const notices = Object.entries(item)
    .filter(([name]) => /(?:^|:)(?:copyright|rights|license)$/i.test(name))
    .flatMap(([, values]) => values)
    .filter(Boolean);
  const compatible = /(?:cc\s+by[ -]?4\.0|creative\s+commons\s+attribution\s+4\.0)/i;
  const restrictive = /all\s+rights\s+reserved|no\s+(?:reuse|reproduction)|third[ -]party\s+(?:content|material)/i;
  if (notices.some((notice) => restrictive.test(notice) || !compatible.test(notice))) return false;
  return !Object.values(item).flat().some((value) => restrictive.test(value));
}

function descriptionText(item: EcFeedItem): string {
  return compact(singleField(item, "description")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<br\s*\/?>/gi, " ")
    .replace(/<[^>]*>/g, " "));
}

function candidateMetadata(item: EcFeedItem, publishedAt: Date): Record<string, unknown> {
  const guid = singleField(item, "guid");
  const categories = [...new Set(fieldValues(item, "category").map(compact).filter(Boolean))];
  return {
    retrievalMethod: "official_rss",
    provider: "ec",
    feedUrl: EC_FEED_URL,
    attribution: EC_ATTRIBUTION,
    processor: EC_PROCESSOR,
    license: "CC BY 4.0",
    licenseUrl: EC_LICENSE_URL,
    contentScope: "European Union feed fields only; linked pages and protected third-party material excluded",
    publishedAt: publishedAt.toISOString(),
    freshnessWindowDays: EC_FRESHNESS_DAYS,
    ...(guid ? { guid } : {}),
    ...(categories.length ? { categories } : {}),
  };
}

function isFresh(publishedAt: Date, now: Date): boolean {
  const age = now.getTime() - publishedAt.getTime();
  return Number.isFinite(age) && age >= 0 && age <= EC_FRESHNESS_DAYS * DAY_MS;
}

function mapCurrentItems(items: EcFeedItem[], now: Date, sourceKey = EC_SOURCE.key): MappedEcItem[] {
  if (!Number.isFinite(now.getTime())) return [];
  const mapped: MappedEcItem[] = [];
  const seen = new Set<string>();
  for (const [index, item] of items.entries()) {
    const title = compact(singleField(item, "title")).slice(0, 500);
    const link = singleField(item, "link");
    const publishedAt = publicationDate(item);
    const canonicalUrl = canonicalEcUrl(link);
    if (!title || !canonicalUrl || !publishedAt || !isFresh(publishedAt, now) || !itemReuseAllowed(item) || seen.has(canonicalUrl)) continue;
    seen.add(canonicalUrl);
    mapped.push({
      item,
      canonicalUrl,
      publishedAt,
      candidate: {
        title,
        url: link,
        snippet: descriptionText(item).slice(0, 2_000),
        domain: "ec.europa.eu",
        sourceKey,
        rank: index + 1,
        rawMetadata: candidateMetadata(item, publishedAt),
      },
    });
  }
  return mapped;
}

export function mapEcFeed(xml: string, options: { now?: Date; sourceKey?: string } = {}): SourceCandidate[] {
  return mapCurrentItems(parseEcFeed(xml), options.now ?? new Date(), options.sourceKey).map(({ candidate }) => candidate);
}

export async function readLimitedXml(
  response: Response,
  options: { provider?: string; maxBytes?: number } = {},
): Promise<{ xml: string; contentType: string }> {
  const provider = options.provider ?? "EC";
  const maxBytes = options.maxBytes ?? EC_MAX_RESPONSE_BYTES;
  const header = response.headers.get("content-type") ?? "";
  const contentType = header.split(";")[0]?.trim().toLowerCase() ?? "";
  const charset = /(?:^|;)\s*charset\s*=\s*["']?([^;"'\s]+)/i.exec(header)?.[1];
  if (!["application/xml", "text/xml", "application/rss+xml"].includes(contentType) || (charset && !/^utf-?8$/i.test(charset))) {
    await response.body?.cancel().catch(() => undefined);
    throw new SourceAdapterError("unsupported", `The ${provider} feed returned an unsupported content type.`);
  }
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes)) {
    await response.body?.cancel().catch(() => undefined);
    throw new SourceAdapterError("unsupported", `The ${provider} feed exceeded the response-size limit.`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SourceAdapterError("parse_error", `The ${provider} feed returned an unreadable response.`);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let xml = "";
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SourceAdapterError("unsupported", `The ${provider} feed exceeded the response-size limit.`);
      }
      try {
        xml += decoder.decode(value, { stream: true });
      } catch {
        await reader.cancel().catch(() => undefined);
        throw new SourceAdapterError("parse_error", `The ${provider} feed is not valid UTF-8 XML.`);
      }
    }
    try {
      xml += decoder.decode();
    } catch {
      throw new SourceAdapterError("parse_error", `The ${provider} feed is not valid UTF-8 XML.`);
    }
  } finally {
    reader.releaseLock();
  }
  return { xml, contentType };
}

export async function fetchEcFeed(
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<EcFeedSnapshot> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? EC_SOURCE.timeoutMs);
  try {
    const response = await fetchImpl(EC_FEED_URL, {
      method: "GET",
      headers: { accept: "application/rss+xml, application/xml, text/xml", "user-agent": "OpportunityAI source adapter" },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const retryable = response.status === 429 || response.status >= 500;
      const code = response.status === 429 ? "rate_limited" : response.status >= 500 ? "provider_unavailable" : response.status === 401 || response.status === 403 ? "blocked" : "network";
      throw new SourceAdapterError(code, `The EC feed returned HTTP ${response.status}.`, { retryable, httpStatus: response.status });
    }
    const { xml, contentType } = await readLimitedXml(response);
    return { xml, contentType, httpStatus: response.status };
  } catch (error) {
    if (error instanceof SourceAdapterError) throw error;
    if (controller.signal.aborted) {
      throw new SourceAdapterError("timeout", "The EC feed request timed out.", { retryable: true });
    }
    throw new SourceAdapterError("network", "The EC feed request failed.", { retryable: true });
  } finally {
    clearTimeout(timeout);
  }
}

function feedPageText(mapped: MappedEcItem): string {
  const description = descriptionText(mapped.item);
  return [
    mapped.candidate.title,
    `Publication date: ${mapped.publishedAt.toISOString()}`,
    ...(description ? [`Description: ${description}`] : []),
    `Official opportunity: ${mapped.candidate.url}`,
    `Source: ${EC_ATTRIBUTION}`,
    `Processor: ${EC_PROCESSOR}`,
    `License: CC BY 4.0 (${EC_LICENSE_URL}); feed fields only, linked page not retrieved.`,
  ].join("\n");
}

export class EcAdapter implements SourceAdapter {
  readonly key = EC_SOURCE.key;
  readonly definition = EC_SOURCE;
  private readonly feedImpl: typeof fetchEcFeed;
  private readonly now: () => Date;
  private readonly cached = new Map<string, MappedEcItem>();
  private responseMetadata: { contentType: string; httpStatus: number } | null = null;

  constructor(deps: { fetchFeed?: typeof fetchEcFeed; now?: () => Date } = {}) {
    this.feedImpl = deps.fetchFeed ?? fetchEcFeed;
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

  private async loadFeed(): Promise<MappedEcItem[]> {
    const snapshot = await this.feedImpl({ timeoutMs: this.definition.timeoutMs });
    const mapped = mapCurrentItems(parseEcFeed(snapshot.xml), this.now(), this.key);
    this.cached.clear();
    for (const item of mapped) this.cached.set(item.canonicalUrl, item);
    this.responseMetadata = { contentType: snapshot.contentType, httpStatus: snapshot.httpStatus };
    return mapped;
  }

  async search(input: SourceSearchInput): Promise<SourceCandidate[]> {
    const limit = Number.isFinite(input.limit) ? Math.max(0, Math.min(Math.floor(input.limit), 50)) : 0;
    if (limit === 0) return [];
    return (await this.loadFeed()).slice(0, limit).map(({ candidate }) => candidate);
  }

  async fetch(url: string): Promise<SourcePageView> {
    const canonicalUrl = canonicalEcUrl(url);
    if (!canonicalUrl) throw new SourceAdapterError("invalid_url", "Only official EC opportunity URLs are supported.");
    let mapped = this.cached.get(canonicalUrl);
    if (!mapped || !isFresh(mapped.publishedAt, this.now())) mapped = (await this.loadFeed()).find((item) => item.canonicalUrl === canonicalUrl);
    if (!mapped || !isFresh(mapped.publishedAt, this.now())) {
      throw new SourceAdapterError("unsupported", "No current EC feed evidence exists for this opportunity.");
    }
    return {
      finalUrl: canonicalUrl,
      title: mapped.candidate.title,
      domain: "ec.europa.eu",
      retrievedAt: this.now(),
      textContent: feedPageText(mapped),
      links: [],
      structuredData: mapped.item,
      publication: {
        host: "ec.europa.eu",
        publishedAt: mapped.publishedAt,
        publishedAtOrigin: null,
        declaredPublisher: EC_ATTRIBUTION,
        selfReferentialIdentity: false,
        selfCanonical: false,
        legalEntityDeclared: false,
      },
      publishedAt: mapped.publishedAt,
      publisherName: EC_ATTRIBUTION,
      organizerName: null,
      pageKind: "program_page",
      httpStatus: this.responseMetadata?.httpStatus ?? null,
      contentType: this.responseMetadata?.contentType ?? null,
    };
  }

  normalize(raw: unknown): SourceCandidate[] {
    const xml = typeof raw === "string" ? raw : raw && typeof raw === "object" && "xml" in raw && typeof raw.xml === "string" ? raw.xml : null;
    return xml === null ? [] : mapEcFeed(xml);
  }
}
