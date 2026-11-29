export const PUBLISHER_POLICY_VERSION = "publisher-groups-1";

export type IndependenceStatus = "independent" | "mirror" | "syndicated_copy" | "unknown";

export type IndependenceBasis =
  | "publisher_metadata"
  | "registrable_domain"
  | "copy_cluster"
  | "canonical_origin"
  | "config_group";

export type IndependenceAssignment = {
  group: string | null;
  status: IndependenceStatus;
  basis: IndependenceBasis | null;
  reason: string;
};

export type PublisherGroupConfig = Readonly<Record<string, string>>;

/**
 * One company can operate several domains. The map is deliberately code-owned
 * and versioned: changing it changes corroboration, so it must be reviewed and
 * bump PUBLISHER_POLICY_VERSION.
 */
export const PUBLISHER_GROUP_OVERRIDES: PublisherGroupConfig = {};

const MULTI_PART_SUFFIXES = new Set([
  "ac.uk", "co.uk", "gov.uk", "ltd.uk", "me.uk", "net.uk", "nhs.uk", "org.uk", "plc.uk", "police.uk", "sch.uk",
  "asn.au", "com.au", "edu.au", "gov.au", "id.au", "net.au", "org.au",
  "ac.jp", "co.jp", "go.jp", "gr.jp", "lg.jp", "ne.jp", "or.jp",
  "ac.nz", "co.nz", "geek.nz", "govt.nz", "net.nz", "org.nz", "school.nz",
  "ac.za", "co.za", "gov.za", "net.za", "org.za", "web.za",
  "com.br", "edu.br", "gov.br", "net.br", "org.br",
  "com.cn", "edu.cn", "gov.cn", "net.cn", "org.cn",
  "ac.in", "co.in", "edu.in", "gov.in", "net.in", "org.in", "res.in",
  "co.kr", "ac.kr", "go.kr", "ne.kr", "or.kr", "re.kr",
  "com.mx", "edu.mx", "gob.mx", "net.mx", "org.mx",
  "com.tr", "edu.tr", "gov.tr", "k12.tr", "net.tr", "org.tr",
  "com.sg", "edu.sg", "gov.sg", "net.sg", "org.sg",
  "com.hk", "edu.hk", "gov.hk", "net.hk", "org.hk",
  "co.il", "ac.il", "gov.il", "muni.il", "org.il",
  "com.ar", "edu.ar", "gob.ar", "net.ar", "org.ar",
  "com.co", "edu.co", "gov.co", "net.co", "org.co",
  "com.pe", "edu.pe", "gob.pe", "net.pe", "org.pe",
  "co.id", "ac.id", "go.id", "or.id", "web.id",
  "com.my", "edu.my", "gov.my", "net.my", "org.my",
  "com.ph", "edu.ph", "gov.ph", "net.ph", "org.ph",
  "co.th", "ac.th", "go.th", "or.th",
  "com.vn", "edu.vn", "gov.vn", "net.vn", "org.vn",
  "com.ua", "edu.ua", "gov.ua", "net.ua", "org.ua",
  "com.pl", "edu.pl", "gov.pl", "net.pl", "org.pl",
  "com.ru", "edu.ru", "gov.ru", "net.ru", "org.ru",
  "co.at", "ac.at", "gv.at", "or.at",
  "co.hu", "edu.hu", "gov.hu", "org.hu",
  "com.gr", "edu.gr", "gov.gr", "net.gr", "org.gr",
  "com.pt", "edu.pt", "gov.pt", "net.pt", "org.pt",
  "com.es", "edu.es", "gob.es", "net.es", "org.es",
  "com.eg", "edu.eg", "gov.eg", "net.eg", "org.eg",
  "com.sa", "edu.sa", "gov.sa", "net.sa", "org.sa",
  "com.ng", "edu.ng", "gov.ng", "net.ng", "org.ng",
  "com.ke", "ac.ke", "go.ke", "or.ke",
  "com.pk", "edu.pk", "gov.pk", "net.pk", "org.pk",
  "com.bd", "edu.bd", "gov.bd", "net.bd", "org.bd",
]);

export function normalizeHostname(hostname: string): string | null {
  const value = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!value) return null;
  if (value.startsWith("[") && value.endsWith("]")) return value.slice(1, -1);
  return value.replace(/^www\./, "");
}

/**
 * eTLD+1 approximation using a fixed suffix list. Unknown TLDs fall back to
 * the last two labels, which is conservative for independence grouping.
 */
export function registrableDomain(hostname: string): string | null {
  const host = normalizeHostname(hostname);
  if (!host) return null;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":")) return host;
  const labels = host.split(".").filter(Boolean);
  if (labels.length <= 1) return host;
  if (labels.length === 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_PART_SUFFIXES.has(lastTwo)) {
    return labels.slice(-3).join(".");
  }
  return lastTwo;
}

export function normalizePublisherName(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  return normalized.length >= 2 ? normalized : null;
}

export function publisherKey(input: {
  publisherName?: string | null;
  hostname: string;
  overrides?: PublisherGroupConfig;
}): { key: string | null; basis: IndependenceBasis | null; reason: string } {
  const host = normalizeHostname(input.hostname);
  const override = input.overrides && host ? input.overrides[host] : undefined;
  if (override) {
    return { key: `group:${override}`, basis: "config_group", reason: "Configured publisher group override." };
  }
  const name = normalizePublisherName(input.publisherName);
  if (name) {
    return { key: `publisher:${name}`, basis: "publisher_metadata", reason: "Publisher identity from page metadata." };
  }
  const domain = host ? registrableDomain(host) : null;
  if (domain) {
    return { key: `domain:${domain}`, basis: "registrable_domain", reason: "Publisher identity from registrable domain." };
  }
  return { key: null, basis: null, reason: "Publisher identity could not be established." };
}

export type CopyClusterEvidence = {
  publisherKeys: readonly string[];
  declaredOriginKeys: readonly string[];
};

function distinctKeys(values: readonly (string | null | undefined)[]): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))].sort();
}

/**
 * Assigns independence from stored facts only: this document's publisher key,
 * the copy cluster's distinct publishers, and the cluster's declared origins.
 *
 * There is deliberately no inferred origin. A cluster with several publishers
 * and no declaration fails closed to `unknown`, because picking one member as
 * the origin would silently decide which sources count as corroboration.
 */
export function assignIndependence(input: {
  ownPublisherKey: string | null | undefined;
  ownPublisherBasis?: IndependenceBasis | null;
  copyCluster?: CopyClusterEvidence | null;
  declaredOriginKey?: string | null;
}): IndependenceAssignment {
  const own = input.ownPublisherKey?.trim() || null;
  if (!own) {
    return {
      group: null,
      status: "unknown",
      basis: null,
      reason: "Publisher identity could not be established; this source never counts as corroboration.",
    };
  }

  const cluster = input.copyCluster ?? null;
  const clusterOrigins = distinctKeys(cluster?.declaredOriginKeys ?? []);
  if (clusterOrigins.length > 1) {
    return {
      group: null,
      status: "unknown",
      basis: "copy_cluster",
      reason: "The copy cluster declares conflicting origins, so no origin is chosen.",
    };
  }

  const origin = input.declaredOriginKey?.trim() || clusterOrigins[0] || null;
  if (origin && origin !== own) {
    return {
      group: origin,
      status: "syndicated_copy",
      basis: "canonical_origin",
      reason: "The page, or its copy cluster, declares another publisher as the origin.",
    };
  }
  if (origin === own) {
    return {
      group: own,
      status: "independent",
      basis: input.ownPublisherBasis ?? "canonical_origin",
      reason: "This publisher is the declared origin of the copy cluster.",
    };
  }

  const clusterPublishers = distinctKeys(cluster?.publisherKeys ?? []);
  if (clusterPublishers.length > 1) {
    return {
      group: null,
      status: "unknown",
      basis: "copy_cluster",
      reason: "The copy cluster has multiple publishers and declares no origin.",
    };
  }
  if (cluster && clusterPublishers.length === 1) {
    return {
      group: clusterPublishers[0] as string,
      status: "independent",
      basis: "copy_cluster",
      reason: "Every member of the copy cluster belongs to one publisher.",
    };
  }
  return {
    group: own,
    status: "independent",
    basis: input.ownPublisherBasis ?? "registrable_domain",
    reason: "The page belongs to its own publisher group.",
  };
}

export function countsTowardCorroboration(source: {
  independenceStatus: string;
  independenceGroup: string | null;
}): boolean {
  return source.independenceStatus === "independent" && Boolean(source.independenceGroup);
}

export function distinctIndependenceGroups(
  sources: Array<{ independenceStatus: string; independenceGroup: string | null }>,
): string[] {
  return [...new Set(
    sources
      .filter(countsTowardCorroboration)
      .map((source) => source.independenceGroup as string),
  )].sort();
}

/**
 * Corroboration is the number of *other* independent publisher groups that
 * state the same normalized value of the same fact. Only callers that have
 * already applied visibility and reuse filtering in SQL can pass rows in, so a
 * count can never reveal hidden support.
 *
 * A mirror, syndicated or unknown-publisher claim always reports zero: it is
 * not itself an independent confirmation, so showing it a figure borrowed from
 * its origin would overstate what the page proves.
 */
export function corroborationCountsByClaim(
  claims: readonly {
    id: string;
    factKey: string;
    valueHash: string;
    independenceStatus: string;
    independenceGroup: string | null;
  }[],
): Map<string, number> {
  const groupsByFact = new Map<string, Set<string>>();
  for (const claim of claims) {
    if (!countsTowardCorroboration(claim)) continue;
    const key = `${claim.factKey}\u0000${claim.valueHash}`;
    const groups = groupsByFact.get(key) ?? new Set<string>();
    groups.add(claim.independenceGroup as string);
    groupsByFact.set(key, groups);
  }
  const counts = new Map<string, number>();
  for (const claim of claims) {
    if (!countsTowardCorroboration(claim)) {
      counts.set(claim.id, 0);
      continue;
    }
    const groups = groupsByFact.get(`${claim.factKey}\u0000${claim.valueHash}`);
    counts.set(claim.id, Math.max(0, (groups?.size ?? 1) - 1));
  }
  return counts;
}
