import { type PagePublicationSignals } from "../provenance/publication.ts";

/**
 * Reads only what a page declares about its own publication. The result feeds
 * the central publication policy, so every field is a literal metadata reading:
 * prose that merely names a publisher, a domain, a TLD or an adapter key is
 * never a signal here.
 */

const PUBLISHED_META_KEYS = new Set([
  "article:published_time",
  "og:article:published_time",
  "article:published",
  "publication_date",
  "datepublished",
  "dcterms.created",
  "parsely-pub-date",
]);

const PUBLISHER_NAME_META_KEYS = new Set(["og:site_name"]);

const ORGANIZATION_TYPES = new Set([
  "organization",
  "newsmediaorganization",
  "collegeoruniversity",
  "educationalorganization",
  "governmentorganization",
  "researchinstitution",
  "ngofoundation",
  "corporation",
  "librarysystem",
]);

/** Keys an organization node uses to state where it lives. */
const IDENTITY_KEYS = ["url", "@id", "sameAs"] as const;

const MAX_PAGE_DATE_SKEW_MS = 86_400_000;
const MIN_PLAUSIBLE_PUBLISHED_YEAR = 1980;

function metaTags(html: string): { key: string; content: string }[] {
  const tags: { key: string; content: string }[] = [];
  for (const match of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const attributes = match[1] ?? "";
    const key = /\b(?:property|itemprop|name)\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
    const content = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
    const keyValue = (key?.[1] ?? key?.[2] ?? "").trim().toLowerCase();
    const contentValue = (content?.[1] ?? content?.[2] ?? "").trim();
    if (keyValue && contentValue) tags.push({ key: keyValue, content: contentValue });
  }
  return tags;
}

function parseDeclaredDate(value: string | null | undefined, now: Date): Date | null {
  const raw = (value ?? "").trim();
  if (!raw || raw.length > 40) return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  // A page cannot have been published in the future, and an implausibly old
  // date is a parse artefact rather than a publication record.
  if (parsed.getTime() > now.getTime() + MAX_PAGE_DATE_SKEW_MS) return null;
  if (parsed.getUTCFullYear() < MIN_PLAUSIBLE_PUBLISHED_YEAR) return null;
  return parsed;
}

function hasClass(attributes: string, className: string): boolean {
  const value = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
  return (value?.[1] ?? value?.[2] ?? "").split(/\s+/).includes(className);
}

function documentHistoryDate(html: string, now: Date): Date | null {
  for (const list of html.matchAll(/<ul\b([^>]*)>([\s\S]*?)<\/ul\s*>/gi)) {
    if (!hasClass(list[1] ?? "", "document-info__document-history")) continue;
    for (const item of (list[2] ?? "").matchAll(/<li\b[^>]*>([\s\S]*?)<\/li\s*>/gi)) {
      const content = item[1] ?? "";
      const label = /<span\b([^>]*)>\s*Posted:\s*<\/span\s*>/i.exec(content);
      if (!label || !hasClass(label[1] ?? "", "document-info_label")) continue;
      const raw = content.slice(label.index + label[0].length).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      const match = /^(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4})$/.exec(raw);
      if (!match) return null;
      const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
      const year = Number(match[3]);
      const date = new Date(Date.UTC(year, months.indexOf(match[1]!), Number(match[2])));
      if (date.getUTCFullYear() !== year || date.getUTCMonth() !== months.indexOf(match[1]!) || date.getUTCDate() !== Number(match[2])) return null;
      return parseDeclaredDate(date.toISOString(), now);
    }
  }
  return null;
}

function jsonLdNodes(html: string): Record<string, unknown>[] {
  const nodes: Record<string, unknown>[] = [];
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const body = (match[1] ?? "").trim();
    if (!body || body.length > 200_000) continue;
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      continue;
    }
    collectNodes(payload, nodes, 0);
  }
  return nodes;
}

export function extractPageStructuredData(html: string): unknown {
  const payloads: unknown[] = [];
  for (const match of html.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    const body = (match[1] ?? "").trim();
    if (!body || body.length > 200_000) continue;
    try {
      const payload: unknown = JSON.parse(body);
      if (payload && typeof payload === "object") payloads.push(payload);
    } catch {
      continue;
    }
  }
  if (!payloads.length) return null;
  if (payloads.length === 1) return payloads[0];
  return {
    "@graph": payloads.flatMap((payload) => Array.isArray(payload) ? payload : [payload]).slice(0, 60),
  };
}

function collectNodes(value: unknown, out: Record<string, unknown>[], depth: number): void {
  if (depth > 6 || out.length >= 60) return;
  if (Array.isArray(value)) {
    for (const item of value) collectNodes(item, out, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  out.push(record);
  for (const key of ["@graph", "mainEntity", "publisher", "provider", "organization", "author"]) {
    const nested = record[key];
    if (nested) collectNodes(nested, out, depth + 1);
  }
}

function isOrganizationNode(node: Record<string, unknown>): boolean {
  const raw = node["@type"] ?? node["type"];
  const values = Array.isArray(raw) ? raw : [raw];
  return values
    .filter((item): item is string => typeof item === "string")
    .some((item) => ORGANIZATION_TYPES.has(item.toLowerCase()));
}

function nameOf(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (value && typeof value === "object") {
    const name = (value as Record<string, unknown>).name;
    if (typeof name === "string" && name.trim()) return name.trim();
  }
  return null;
}

function stringOrList(value: unknown): string[] {
  if (typeof value === "string" && value.trim()) return [value.trim()];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()));
  return [];
}

/** The declared identity must point at the served host, so the name is bound to this site. */
function isSameHost(declaredHost: string, host: string): boolean {
  return declaredHost === host || declaredHost === `www.${host}` || host === `www.${declaredHost}`;
}

function identityMatchesHost(declaredUrl: string, host: string): boolean {
  try {
    const declared = new URL(declaredUrl);
    if (declared.protocol !== "http:" && declared.protocol !== "https:") return false;
    const declaredHost = declared.hostname.toLowerCase();
    return isSameHost(declaredHost, host);
  } catch {
    return false;
  }
}

function linkHref(html: string, rel: string): string | null {
  for (const match of html.matchAll(/<link\b([^>]*)>/gi)) {
    const attributes = match[1] ?? "";
    const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
    const relValue = (relMatch?.[1] ?? relMatch?.[2] ?? "").trim().toLowerCase();
    if (!relValue.split(/\s+/).includes(rel)) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attributes);
    const value = (href?.[1] ?? href?.[2] ?? "").trim();
    if (value) return value;
  }
  return null;
}

/** A canonical declaration may differ from the served URL only by `www`, a trailing slash or a fragment. */
function isSamePageAs(declared: string, canonicalUrl: string, host: string): boolean {
  try {
    const declaredUrl = new URL(declared, canonicalUrl);
    const target = new URL(canonicalUrl);
    const declaredHost = declaredUrl.hostname.toLowerCase();
    if (!isSameHost(declaredHost, host)) return false;
    const normalize = (url: URL) => `${url.pathname.replace(/\/+$/, "")}${url.search}`;
    return normalize(declaredUrl) === normalize(target);
  } catch {
    return false;
  }
}

export function extractPagePublicationSignals(input: {
  html: string;
  host: string;
  /** Canonical form of the fetched URL, so a tracking-parameter rewrite still matches. */
  canonicalUrl: string;
  now?: Date;
}): PagePublicationSignals {
  const now = input.now ?? new Date();
  const host = input.host.toLowerCase();
  const tags = metaTags(input.html);
  const nodes = jsonLdNodes(input.html);
  const organizations = nodes.filter(isOrganizationNode);

  let publishedAt: Date | null = null;
  let publishedAtOrigin: PagePublicationSignals["publishedAtOrigin"] = null;
  for (const tag of tags) {
    if (!PUBLISHED_META_KEYS.has(tag.key)) continue;
    const date = parseDeclaredDate(tag.content, now);
    if (date) {
      publishedAt = date;
      publishedAtOrigin = "article_meta";
      break;
    }
  }
  if (!publishedAt) {
    for (const node of nodes) {
      const date = parseDeclaredDate(nameOf(node["datePublished"] ?? node["uploadDate"]), now);
      if (date) {
        publishedAt = date;
        publishedAtOrigin = "jsonld";
        break;
      }
    }
  }
  if (!publishedAt) {
    publishedAt = documentHistoryDate(input.html, now);
    if (publishedAt) publishedAtOrigin = "document_history";
  }

  let declaredPublisher: string | null = null;
  let openGraphSiteName: string | null = null;
  for (const tag of tags) {
    if (!PUBLISHER_NAME_META_KEYS.has(tag.key)) continue;
    if (tag.content.length >= 2 && tag.content.length <= 200) {
      declaredPublisher = tag.content;
      openGraphSiteName = tag.content;
      break;
    }
  }
  if (!declaredPublisher) {
    for (const organization of organizations) {
      const name = nameOf(organization["name"] ?? organization["legalName"] ?? organization["alternateName"]);
      if (name && name.length <= 200) {
        declaredPublisher = name;
        break;
      }
    }
  }

  const identityUrls: string[] = tags
    .filter((tag) => tag.key === "article:publisher")
    .map((tag) => tag.content);
  if (openGraphSiteName) {
    identityUrls.push(...tags.filter((tag) => tag.key === "og:url").map((tag) => tag.content));
  }
  for (const organization of organizations) {
    for (const key of IDENTITY_KEYS) identityUrls.push(...stringOrList(organization[key]));
  }
  const selfReferentialIdentity = identityUrls.some((candidate) => identityMatchesHost(candidate, host));

  const canonicalHref = linkHref(input.html, "canonical");
  const selfCanonical = canonicalHref ? isSamePageAs(canonicalHref, input.canonicalUrl, host) : false;

  const legalEntityDeclared = /(?:\bempressum\b|\bimprint\b|\blegal notice\b|\bregistered (?:charity|company|nonprofit|association)\b|©|&#169;|&copy;)/i
    .test(input.html.slice(0, 400_000));

  return {
    host,
    publishedAt,
    publishedAtOrigin,
    declaredPublisher,
    selfReferentialIdentity,
    selfCanonical,
    legalEntityDeclared,
  };
}
