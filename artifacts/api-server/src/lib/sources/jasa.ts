import { searchInternalCatalog } from "../internal-catalog.ts";
import { JASA_CATALOG_URL } from "../jasa-archive.ts";
import { safeHttpUrl } from "../research-source.ts";
import { OfficialPageAdapter } from "./official-page.ts";
import {
  SourceAdapterError,
  type SourceAdapter,
  type SourceCandidate,
  type SourceCapability,
  type SourceDefinition,
  type SourceFetchOptions,
  type SourceHealth,
  type SourceSearchInput,
} from "./types.ts";

export const JASA_SOURCE: SourceDefinition = {
  key: "jasa",
  name: "JASA opportunity catalog",
  sourceType: "catalog",
  baseUrl: "https://www.jasa.dev",
  adapterKey: "jasa",
  enabled: true,
  capabilities: { search: true, fetch: true, pagination: true, structured_data: false },
  rateLimit: { requestsPerMinute: 30 },
  timeoutMs: 8_000,
  termsStatus: "allowed",
  contentTermsStatus: "allowed",
  reusePolicy: "excerpt",
};

export type JasaListingFixture = {
  externalId?: string;
  title?: unknown;
  url?: unknown;
  summary?: unknown;
  category?: unknown;
};

type JasaAdapterDeps = {
  env?: NodeJS.ProcessEnv;
  internalSearch?: (input: SourceSearchInput) => Promise<SourceCandidate[]>;
  pageAdapter?: OfficialPageAdapter;
};

export function jasaIngestionApproved(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.JASA_INGESTION_APPROVED?.trim().toLowerCase() === "true";
}

export function normalizeJasaFixtures(raw: unknown): SourceCandidate[] {
  if (!Array.isArray(raw)) {
    throw new SourceAdapterError("parse_error", "JASA fixtures must be an array of listing objects.");
  }
  const candidates: SourceCandidate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const listing = item as JasaListingFixture;
    if (typeof listing.title !== "string" || typeof listing.url !== "string") continue;
    const title = listing.title.replace(/\s+/g, " ").trim();
    if (!title) continue;
    let url: URL;
    try {
      url = safeHttpUrl(listing.url);
    } catch {
      continue;
    }
    candidates.push({
      title: title.slice(0, 500),
      url: url.toString(),
      snippet: typeof listing.summary === "string" ? listing.summary.trim().slice(0, 2_000) : "",
      domain: url.hostname,
      sourceKey: JASA_SOURCE.key,
      rawMetadata: {
        catalog: "jasa",
        externalId: typeof listing.externalId === "string" ? listing.externalId : null,
        category: typeof listing.category === "string" ? listing.category : null,
        fixture: true,
      },
    });
  }
  return candidates;
}

export class JasaAdapter implements SourceAdapter {
  readonly key = JASA_SOURCE.key;
  readonly definition = JASA_SOURCE;
  private readonly env: NodeJS.ProcessEnv;
  private readonly internalSearch: (input: SourceSearchInput) => Promise<SourceCandidate[]>;
  private readonly pageAdapter: OfficialPageAdapter;

  constructor(deps: JasaAdapterDeps = {}) {
    this.env = deps.env ?? process.env;
    this.internalSearch = deps.internalSearch ?? searchInternalCatalog;
    this.pageAdapter = deps.pageAdapter ?? new OfficialPageAdapter({ env: this.env });
  }

  validateConfig() {
    if (!jasaIngestionApproved(this.env)) {
      return {
        ok: false,
        reason: "Scoped JASA ingestion requires JASA_INGESTION_APPROVED=true.",
      };
    }
    return { ok: true };
  }

  getCapabilities(): Partial<Record<SourceCapability, boolean>> {
    return this.definition.capabilities;
  }

  getHealth(): SourceHealth {
    const config = this.validateConfig();
    return config.ok ? { status: "unknown" } : { status: "blocked", reason: config.reason };
  }

  private async catalogCandidates(input: SourceSearchInput): Promise<SourceCandidate[]> {
    if (!this.validateConfig().ok) {
      throw new SourceAdapterError("terms_restricted", "Scoped JASA ingestion authorization is not enabled.");
    }
    const limit = Number.isFinite(input.limit) ? Math.max(1, Math.min(20, Math.floor(input.limit))) : 5;
    const candidates = await this.internalSearch({ ...input, limit });
    return candidates.filter((candidate) => candidate.sourceKey === this.key).slice(0, limit);
  }

  async search(input: SourceSearchInput): Promise<SourceCandidate[]> {
    return this.catalogCandidates(input);
  }

  async discover(): Promise<SourceCandidate[]> {
    return this.catalogCandidates({ queries: [JASA_CATALOG_URL], limit: 20 });
  }

  async fetch(url: string, options: SourceFetchOptions = {}): Promise<Awaited<ReturnType<OfficialPageAdapter["fetch"]>>> {
    if (!this.validateConfig().ok) {
      throw new SourceAdapterError("terms_restricted", "Scoped JASA ingestion authorization is not enabled.");
    }
    let parsed: URL;
    try {
      parsed = safeHttpUrl(url);
    } catch {
      throw new SourceAdapterError("invalid_url", "The JASA page URL is invalid.");
    }
    if (parsed.hostname !== "www.jasa.dev" && parsed.hostname !== "jasa.dev") {
      throw new SourceAdapterError("blocked", "The JASA adapter only collects pages from jasa.dev.");
    }
    return this.pageAdapter.fetch(parsed.toString(), options);
  }

  normalize(raw: unknown): SourceCandidate[] {
    return normalizeJasaFixtures(raw);
  }
}
