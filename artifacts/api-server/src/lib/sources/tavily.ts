import { createHash } from "node:crypto";
import {
  canonicalizeSourceUrl,
  extractTavily,
  mapTavily,
  mapTavilyResults,
  ResearchProviderError,
  searchTavily,
  SourcePageError,
  type TavilyExtractResponse,
  type SearchResult,
} from "../research-source.ts";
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

export const TAVILY_SOURCE: SourceDefinition = {
  key: "tavily",
  name: "Tavily web search",
  sourceType: "search_provider",
  baseUrl: "https://api.tavily.com",
  adapterKey: "tavily",
  enabled: true,
  capabilities: { search: true, fetch: true, pagination: false, structured_data: false },
  rateLimit: { requestsPerMinute: 30 },
  timeoutMs: 8_000,
  termsStatus: "allowed",
};

const JASA_CATALOG_URL = "https://www.jasa.dev/opportunities";
const JASA_DOMAIN = "jasa.dev";
const MAX_QUERIES = 8;
const MAX_CANDIDATES = 20;
const MAX_CACHE_ENTRIES = 128;
const REQUEST_CREDIT_ESTIMATE = 1;
const EXTRACT_TIMEOUT_MS = 30_000;

type ProviderSearch = typeof searchTavily;
type ProviderMap = typeof mapTavily;
type ProviderExtract = typeof extractTavily;
type InternalSearch = (input: SourceSearchInput) => Promise<SourceCandidate[]>;
type SearchHistoryEvent = {
  kind: "provider_search";
  message: string;
  status: "completed" | "failed";
  metadata: Record<string, unknown>;
};

type TavilyAdapterDeps = {
  search?: ProviderSearch;
  map?: ProviderMap;
  extract?: ProviderExtract;
  internalSearch?: InternalSearch;
  recordEvent?: (event: SearchHistoryEvent) => Promise<void>;
  env?: NodeJS.ProcessEnv;
  sleep?: (delayMs: number) => Promise<void>;
  now?: () => number;
  random?: () => number;
};

type RequestBudget = { requests: number; credits: number };
type CacheEntry = { expiresAt: number; value: unknown };
type SearchStats = {
  internalCount: number;
  externalCount: number;
  cacheHit: boolean;
  requestCount: number;
  estimatedCredits: number;
};

const responseCache = new Map<string, CacheEntry>();

export function mapTavilyError(error: unknown): SourceAdapterError {
  if (error instanceof SourceAdapterError) return error;
  if (error instanceof ResearchProviderError) {
    const status = error.status;
    if (status === 429) {
      return new SourceAdapterError("rate_limited", "The search provider is rate limiting requests.", {
        retryable: true,
        httpStatus: status,
        retryAfterMs: error.retryAfterMs,
      });
    }
    if (status != null && status >= 500) {
      return new SourceAdapterError("provider_unavailable", "The search provider is temporarily unavailable.", {
        retryable: true,
        httpStatus: status,
        retryAfterMs: error.retryAfterMs,
      });
    }
    if (status === 401) {
      return new SourceAdapterError("unauthorized", "The search provider rejected the configured credentials.", {
        retryable: false,
        httpStatus: status,
      });
    }
    if (status === 403) {
      return new SourceAdapterError("blocked", "The search provider refused the request.", {
        retryable: false,
        httpStatus: status,
      });
    }
    if (status != null) {
      return new SourceAdapterError("validation", "The search provider rejected the request.", {
        retryable: false,
        httpStatus: status,
      });
    }
    if (/not configured/i.test(error.message)) {
      return new SourceAdapterError("validation", "TAVILY_API_KEY is not configured.");
    }
    if (/query is empty|requires at least one valid URL/i.test(error.message)) {
      return new SourceAdapterError("validation", "The search provider request is invalid.");
    }
    if (/timed out/i.test(error.message)) {
      return new SourceAdapterError("timeout", "The search provider request timed out.", { retryable: true });
    }
    if (/invalid json|invalid (?:search|map|extract) response|response-size limit/i.test(error.message)) {
      return new SourceAdapterError("parse_error", "The search provider returned an unreadable response.", {
        retryable: false,
      });
    }
    return new SourceAdapterError("network", "The search provider request failed.", { retryable: true });
  }
  if (error instanceof SourcePageError) {
    if (/could not be resolved/i.test(error.message)) {
      return new SourceAdapterError("network", "The source host could not be resolved.", { retryable: true });
    }
    if (/invalid/i.test(error.message)) {
      return new SourceAdapterError("invalid_url", "The source URL is invalid.");
    }
    return new SourceAdapterError("ssrf_blocked", "The source URL is not allowed by the network policy.");
  }
  return new SourceAdapterError("network", "The search provider request failed.", { retryable: true });
}

function integerSetting(env: NodeJS.ProcessEnv, key: string, fallback: number, min: number, max: number): number {
  const parsed = Number(env[key]);
  return Number.isInteger(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}

function normalizedQueries(queries: string[], maxQueries: number): string[] {
  return [...new Set(queries
    .filter((query): query is string => typeof query === "string")
    .map((query) => query.replace(/\s+/g, " ").trim().slice(0, 1_000))
    .filter(Boolean))]
    .slice(0, maxQueries);
}

function isJasaQuery(query: string): boolean {
  return /\bjasa\b|jasa\.dev/i.test(query);
}

function isCatalogQuery(query: string): boolean {
  return /\b(?:catalog|catalogue|directory|archive)\b/i.test(query);
}

function toCandidate(
  result: SearchResult,
  sourceKey: string,
  query?: string,
  rank?: number,
  retrievalMethod = "web_search",
): SourceCandidate {
  return {
    title: result.title,
    url: result.url,
    snippet: result.snippet,
    domain: result.domain,
    sourceKey,
    rawMetadata: { retrievalMethod, provider: "tavily" },
    ...(query ? { query } : {}),
    ...(rank != null ? { rank } : {}),
  };
}

function cloneCacheValue<T>(value: T): T {
  return structuredClone(value);
}

export class TavilyAdapter implements SourceAdapter {
  readonly key = TAVILY_SOURCE.key;
  readonly definition = TAVILY_SOURCE;
  private readonly searchImpl: ProviderSearch;
  private readonly mapImpl: ProviderMap;
  private readonly extractImpl: ProviderExtract;
  private readonly internalSearch?: InternalSearch;
  private readonly recordEvent?: (event: SearchHistoryEvent) => Promise<void>;
  private readonly env: NodeJS.ProcessEnv;
  private readonly sleep: (delayMs: number) => Promise<void>;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly budgets = new Map<string, RequestBudget>();
  private activeBudget?: { key: string; value: RequestBudget };
  private anonymousBudgetSequence = 0;

  constructor(deps: TavilyAdapterDeps = {}) {
    this.searchImpl = deps.search ?? searchTavily;
    this.mapImpl = deps.map ?? mapTavily;
    this.extractImpl = deps.extract ?? extractTavily;
    this.internalSearch = deps.internalSearch;
    this.recordEvent = deps.recordEvent;
    this.env = deps.env ?? process.env;
    this.sleep = deps.sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
  }

  validateConfig() {
    if (!this.env.TAVILY_API_KEY?.trim()) {
      return { ok: false, reason: "TAVILY_API_KEY is not configured." };
    }
    return { ok: true };
  }

  getCapabilities(): Partial<Record<SourceCapability, boolean>> {
    return this.definition.capabilities;
  }

  getHealth(): SourceHealth {
    const config = this.validateConfig();
    return config.ok ? { status: "unknown" } : { status: "degraded", reason: config.reason };
  }

  private maxRequests(): number {
    return integerSetting(this.env, "TAVILY_MAX_REQUESTS_PER_RUN", 8, 0, 64);
  }

  private maxCredits(): number {
    return integerSetting(this.env, "TAVILY_MAX_CREDITS_PER_RUN", 8, 0, 128);
  }

  private maxQueries(): number {
    return integerSetting(this.env, "TAVILY_MAX_QUERIES_PER_RUN", 4, 1, MAX_QUERIES);
  }

  private cacheTtlMs(): number {
    return integerSetting(this.env, "TAVILY_CACHE_TTL_SECONDS", 900, 0, 86_400) * 1_000;
  }

  private budgetFor(runId?: string): { key: string; value: RequestBudget } {
    const key = runId?.trim() || `anonymous:${++this.anonymousBudgetSequence}`;
    const existing = this.budgets.get(key);
    if (existing) return { key, value: existing };
    const value = { requests: 0, credits: 0 };
    this.budgets.set(key, value);
    while (this.budgets.size > MAX_CACHE_ENTRIES) {
      const oldest = this.budgets.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.budgets.delete(oldest);
    }
    return { key, value };
  }

  private consumeBudget(budget: RequestBudget): void {
    if (budget.requests >= this.maxRequests() || budget.credits + REQUEST_CREDIT_ESTIMATE > this.maxCredits()) {
      throw new SourceAdapterError("rate_limited", "The Tavily request budget for this run is exhausted.", {
        retryable: false,
      });
    }
    budget.requests += 1;
    budget.credits += REQUEST_CREDIT_ESTIMATE;
  }

  private async requestWithRetry<T>(budget: RequestBudget, invoke: () => Promise<T>): Promise<T> {
    const maxRetries = integerSetting(this.env, "TAVILY_MAX_RETRIES", 1, 0, 3);
    const baseMs = integerSetting(this.env, "TAVILY_RETRY_BASE_MS", 250, 0, 5_000);
    const maxMs = integerSetting(this.env, "TAVILY_RETRY_MAX_MS", 2_000, 0, 30_000);
    for (let attempt = 0; ; attempt += 1) {
      this.consumeBudget(budget);
      try {
        return await invoke();
      } catch (error) {
        const mapped = mapTavilyError(error);
        if (!mapped.retryable || attempt >= maxRetries) throw mapped;
        const exponential = Math.min(maxMs, baseMs * 2 ** attempt);
        const jittered = Math.round(exponential * (0.5 + 0.5 * Math.max(0, Math.min(1, this.random()))));
        const delayMs = Math.min(maxMs, Math.max(jittered, mapped.retryAfterMs ?? 0));
        if (delayMs > 0) await this.sleep(delayMs);
      }
    }
  }

  private cacheKey(operation: string, payload: Record<string, unknown>): string {
    const hash = createHash("sha256");
    hash.update(operation);
    hash.update("\0");
    hash.update(this.env.TAVILY_API_KEY?.trim() ?? "");
    hash.update("\0");
    hash.update(JSON.stringify(payload));
    return hash.digest("hex");
  }

  private readCache<T>(operation: string, payload: Record<string, unknown>): { hit: boolean; value?: T } {
    const ttlMs = this.cacheTtlMs();
    if (ttlMs <= 0) return { hit: false };
    const key = this.cacheKey(operation, payload);
    const entry = responseCache.get(key);
    if (!entry) return { hit: false };
    if (entry.expiresAt <= this.now()) {
      responseCache.delete(key);
      return { hit: false };
    }
    return { hit: true, value: cloneCacheValue(entry.value as T) };
  }

  private writeCache(operation: string, payload: Record<string, unknown>, value: unknown): void {
    const ttlMs = this.cacheTtlMs();
    if (ttlMs <= 0) return;
    const now = this.now();
    for (const [key, entry] of responseCache) {
      if (entry.expiresAt <= now) responseCache.delete(key);
    }
    const key = this.cacheKey(operation, payload);
    responseCache.set(key, { expiresAt: now + ttlMs, value: cloneCacheValue(value) });
    while (responseCache.size > MAX_CACHE_ENTRIES) {
      const oldest = responseCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      responseCache.delete(oldest);
    }
  }

  private async loadInternalCatalog(input: SourceSearchInput): Promise<SourceCandidate[]> {
    if (this.internalSearch) return this.internalSearch(input);
    try {
      const { searchInternalCatalog } = await import("../internal-catalog.ts");
      return await searchInternalCatalog(input);
    } catch {
      // The catalog is an enhancement. A database outage may fall back to external
      // discovery, but it must never cause private rows to be returned.
      return [];
    }
  }

  private async recordSearchHistory(
    runId: string | undefined,
    query: string,
    stats: SearchStats,
    error?: SourceAdapterError,
  ): Promise<void> {
    if (!runId) return;
    const event: SearchHistoryEvent = {
      kind: "provider_search",
      message: error ? "Tavily discovery failed." : "Tavily discovery completed.",
      status: error ? "failed" : "completed",
      metadata: {
        provider: "tavily",
        query,
        cacheHit: stats.cacheHit,
        internalCount: stats.internalCount,
        externalCount: stats.externalCount,
        estimatedCredits: stats.estimatedCredits,
        requestCount: stats.requestCount,
        status: error ? "failed" : "completed",
        ...(error ? { errorCode: error.code } : {}),
      },
    };
    try {
      if (this.recordEvent) {
        await this.recordEvent(event);
      } else {
        const { addRunEvent } = await import("../research-engine/events.ts");
        await addRunEvent(runId, event.kind, event.message, event.status, event.metadata);
      }
    } catch {
      // Search results remain usable if best-effort provider history cannot be written.
    }
  }

  async search(input: SourceSearchInput): Promise<SourceCandidate[]> {
    const runId = typeof input.runId === "string" && input.runId.trim() ? input.runId.trim() : undefined;
    const budget = this.budgetFor(runId);
    this.activeBudget = budget;
    const requestsBefore = budget.value.requests;
    const creditsBefore = budget.value.credits;
    const limit = Number.isFinite(input.limit) ? Math.max(1, Math.min(MAX_CANDIDATES, Math.floor(input.limit))) : 5;
    const queries = normalizedQueries(Array.isArray(input.queries) ? input.queries : [], this.maxQueries());
    const candidates: SourceCandidate[] = [];
    const seen = new Set<string>();
    const stats: SearchStats = {
      internalCount: 0,
      externalCount: 0,
      cacheHit: false,
      requestCount: 0,
      estimatedCredits: 0,
    };
    let failure: SourceAdapterError | undefined;

    const append = (results: SourceCandidate[], query: string) => {
      for (const result of results) {
        if (candidates.length >= limit) break;
        let canonical: string;
        try {
          canonical = canonicalizeSourceUrl(result.url);
        } catch {
          continue;
        }
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        candidates.push({ ...result, rank: candidates.length + 1, query });
      }
    };

    try {
      const internal = await this.loadInternalCatalog({ ...input, limit });
      append(internal, queries[0] ?? "");
      stats.internalCount = candidates.length;
      if (candidates.length < limit && queries.length) {
        const config = this.validateConfig();
        if (!config.ok) {
          if (candidates.length) return candidates;
          throw new SourceAdapterError("validation", config.reason ?? "The search provider is not configured.");
        }
        let lastError: SourceAdapterError | undefined;
        const mapQuery = queries.find((query) => isJasaQuery(query) || isCatalogQuery(query));
        if (mapQuery && candidates.length < limit) {
          const mapRequest = {
            url: JASA_CATALOG_URL,
            instructions: mapQuery,
            includeDomains: [JASA_DOMAIN],
            limit: Math.min(10, limit - candidates.length),
          };
          try {
            const cached = this.readCache<Awaited<ReturnType<ProviderMap>>>("map", mapRequest);
            stats.cacheHit ||= cached.hit;
            const response = cached.hit
              ? cached.value!
              : await this.requestWithRetry(budget.value, () => this.mapImpl(JASA_CATALOG_URL, {
                apiKey: this.env.TAVILY_API_KEY?.trim(),
                instructions: mapQuery,
                includeDomains: [JASA_DOMAIN],
                limit: mapRequest.limit,
              }));
            if (!cached.hit) this.writeCache("map", mapRequest, response);
            append(response.results.map((result) => toCandidate(result, this.key, mapQuery, undefined, "web_map")), mapQuery);
            stats.externalCount = candidates.length - stats.internalCount;
          } catch (error) {
            lastError = mapTavilyError(error);
          }
        }

        const primaryPlans = queries.map((query) => ({
          query,
          includeDomains: isJasaQuery(query) ? [JASA_DOMAIN] : undefined,
        }));
        const broadPlans = queries
          .filter(isJasaQuery)
          .map((query) => ({
            query: `${query} official application eligibility`,
            includeDomains: undefined,
          }));
        const primaryCount = broadPlans.length
          ? Math.min(primaryPlans.length, Math.max(1, this.maxQueries() - 1))
          : primaryPlans.length;
        const plans = [...primaryPlans.slice(0, primaryCount), ...broadPlans.slice(0, this.maxQueries() - primaryCount)];

        for (const plan of plans) {
          if (candidates.length >= limit) break;
          const request = {
            query: plan.query,
            maxResults: Math.min(5, limit - candidates.length),
            ...(plan.includeDomains ? { includeDomains: plan.includeDomains } : {}),
          };
          try {
            const cached = this.readCache<Awaited<ReturnType<ProviderSearch>>>("search", request);
            stats.cacheHit ||= cached.hit;
            const response = cached.hit
              ? cached.value!
              : await this.requestWithRetry(budget.value, () => this.searchImpl(plan.query, {
                apiKey: this.env.TAVILY_API_KEY?.trim(),
                maxResults: request.maxResults,
                ...(plan.includeDomains ? { includeDomains: plan.includeDomains } : {}),
              }));
            if (!cached.hit) this.writeCache("search", request, response);
            append(response.results.map((result) => toCandidate(result, this.key, plan.query)), plan.query);
            stats.externalCount = candidates.length - stats.internalCount;
          } catch (error) {
            lastError = mapTavilyError(error);
            if (lastError.code === "rate_limited" || lastError.code === "unauthorized" || lastError.code === "blocked") break;
          }
        }
        if (!candidates.length && lastError) throw lastError;
      }
      return candidates;
    } catch (error) {
      failure = mapTavilyError(error);
      throw failure;
    } finally {
      stats.requestCount = budget.value.requests - requestsBefore;
      stats.estimatedCredits = budget.value.credits - creditsBefore;
      await this.recordSearchHistory(runId, queries[0] ?? "", stats, failure);
    }
  }

  async fetch(url: string): Promise<SourcePageView> {
    const config = this.validateConfig();
    if (!config.ok) {
      throw new SourceAdapterError("validation", config.reason ?? "The search provider is not configured.");
    }
    const budget = this.activeBudget ?? this.budgetFor();
    this.activeBudget = budget;
    let response: TavilyExtractResponse;
    try {
      response = await this.requestWithRetry(budget.value, () => this.extractImpl(url, {
        apiKey: this.env.TAVILY_API_KEY?.trim(),
        timeoutMs: EXTRACT_TIMEOUT_MS,
      }));
    } catch (error) {
      throw mapTavilyError(error);
    }
    let requestedCanonical: string;
    try {
      requestedCanonical = canonicalizeSourceUrl(url);
    } catch (error) {
      throw mapTavilyError(error);
    }
    const page = response.results.find((result) => {
      try {
        return canonicalizeSourceUrl(result.finalUrl) === requestedCanonical;
      } catch {
        return false;
      }
    });
    if (!page || page.textContent.trim().length < 40) {
      throw new SourceAdapterError("unsupported", "Tavily could not extract readable content from this page.", {
        retryable: false,
      });
    }
    return {
      finalUrl: page.finalUrl,
      title: page.title,
      domain: page.domain,
      retrievedAt: new Date(),
      textContent: page.textContent,
      links: page.links,
      publishedAt: page.publishedAt,
      publisherName: page.publisherName,
      httpStatus: response.httpStatus,
      contentType: "text/markdown",
    };
  }

  normalize(raw: unknown): SourceCandidate[] {
    try {
      return mapTavilyResults(raw).map((result) => toCandidate(result, this.key));
    } catch (error) {
      throw mapTavilyError(error);
    }
  }
}
