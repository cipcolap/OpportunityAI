import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  agentRunsTable,
  db,
  opportunitySourcesTable,
  researchCandidatesTable,
  researchJobsTable,
} from "@workspace/db";
import { classifySourcePage, canonicalizeSourceUrl, MAX_RESULTS } from "../research-source.ts";
import { persistSourceBundle, SourcePersistenceError } from "../research-persistence.ts";
import { candidateRetrievalMethod, normalizeCandidate, type NormalizedCandidate } from "../sources/candidate.ts";
import { createAdapter, createIngestionAdapters, createOfficialPageAdapter, getSourceDefinition, isIngestionAllowed, sourceContentTermsStatus } from "../sources/registry.ts";
import { mapPageError, type OfficialPageAdapter } from "../sources/official-page.ts";
import { SourceAdapterError, type SourceAdapter, type SourceFetchOptions, type SourcePageView, type SourceSearchOutcome } from "../sources/types.ts";
import { getProfile } from "../domain.ts";
import { logger } from "../logger.ts";
import { enqueueJob, markJobCancelled, markJobCompleted, type ClaimedResearchJob } from "./queue.ts";
import { addRunEvent, RUN_EVENT_KINDS } from "./events.ts";
import { buildDeterministicQuery, planQueries } from "./plan.ts";
import { searchSources } from "./search.ts";
import { isRunCancelled, markRunRunning } from "./lifecycle.ts";
import { jobTimeoutMs, runTimeoutMs, sanitizeErrorMessage, summarizeErrors, decideJobFailure } from "./policy.ts";
import { linkExistingOpportunity, persistSourcePage } from "./persist.ts";
import { recordSourceHealth } from "./health.ts";
import { JobLeaseLostError, RunNotWritableError } from "./errors.ts";
import { throwIfLeaseLost } from "./heartbeat.ts";
import { assertRunWritable, type JobLease } from "./guards.ts";
import { detectCurrentCycle, detectPageKind } from "../provenance/authority.ts";
import { CLAIM_EXTRACTOR_VERSION } from "../provenance/claims.ts";
import { contentHash } from "../provenance/fingerprint.ts";
import { extractModelAssistedClaims } from "../provenance/model-claims.ts";
import {
  DOCUMENT_EXCERPT_LIMIT,
  loadDocumentById,
  loadLatestDocumentForUrl,
  provenanceSchemaReady,
  recordCandidateDiscovery,
  recordDocument,
  type DocumentRow,
} from "../provenance/repository.ts";

const MAX_DISCOVERED_LINKS = 3;
const MAX_CATALOG_CANDIDATES = 50;
const PAGE_FETCH_ATTEMPTS = 2;

type Logger = typeof logger;

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, 12);
}

function parseFilters(value: Record<string, unknown> | null | undefined): { types?: string[]; countries?: string[] } {
  if (!value || typeof value !== "object") return {};
  return { types: stringArray(value.types), countries: stringArray(value.countries) };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadRun(runId: string) {
  const [run] = await db.select().from(agentRunsTable).where(eq(agentRunsTable.id, runId)).limit(1);
  return run ?? null;
}

export async function executePlanJob(job: ClaimedResearchJob, signal?: AbortSignal): Promise<void> {
  const log = logger.child({ component: "research-worker", jobId: job.id, runId: job.runId, jobKind: job.kind });
  const run = await loadRun(job.runId);
  if (!run || run.status === "cancelled" || run.status === "completed" || run.status === "partial" || run.status === "failed") {
    await markJobCancelled(job.id, job.workerId, "Research run is no longer active.");
    return;
  }

  throwIfLeaseLost(signal);
  await markRunRunning(run.id);
  const filters = parseFilters(run.filters);
  const profile = await getProfile(run.userId);
  const plan = await planQueries({ goal: run.goal, ...filters }, profile ?? null);

  await db
    .update(agentRunsTable)
    .set({ plannedQueries: plan.queries, updatedAt: new Date() })
    .where(and(eq(agentRunsTable.id, run.id), inArray(agentRunsTable.status, ["queued", "running"])));

  await addRunEvent(
    run.id,
    "planning",
    plan.source === "llm"
      ? `Planned ${plan.queries.length} focused search queries.`
      : "AI planning was unavailable; using a deterministic bounded query.",
    "completed",
    {
      source: plan.source,
      queryCount: plan.queries.length,
      title: plan.source === "llm" ? "AI" : "Deterministic",
      ...(plan.note ? { note: sanitizeErrorMessage(plan.note) } : {}),
    },
  );

  throwIfLeaseLost(signal);
  if (await isRunCancelled(run.id)) {
    await markJobCancelled(job.id, job.workerId, "Research run was cancelled.");
    return;
  }

  const adapters = createIngestionAdapters();
  for (const adapter of adapters) {
    await enqueueJob({ runId: run.id, kind: "source", sourceKey: adapter.key });
    await addRunEvent(run.id, "planning", `Registered source: ${adapter.definition.name}.`, "completed", {
      sourceKey: adapter.key,
      title: adapter.definition.name,
      capabilities: adapter.getCapabilities(),
      termsStatus: adapter.definition.termsStatus,
    });
  }

  throwIfLeaseLost(signal);
  await markJobCompleted(job.id, job.workerId);
  log.info({ sourceCount: adapters.length, queryCount: plan.queries.length }, "Research plan ready");
}

function selectQueries(run: typeof agentRunsTable.$inferSelect): string[] {
  const planned = Array.isArray(run.plannedQueries)
    ? run.plannedQueries.filter((query): query is string => typeof query === "string" && query.trim().length > 0)
    : [];
  if (planned.length) return planned.slice(0, 4);
  const filters = parseFilters(run.filters);
  const fallback = buildDeterministicQuery({ goal: run.goal, ...filters });
  return fallback ? [fallback] : [run.goal];
}

export async function ensureCandidateInTransaction(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  runId: string,
  candidate: NormalizedCandidate,
  lease: JobLease,
  options: { provenanceReady?: boolean; observedAt?: Date } = {},
) {
  await assertRunWritable(tx, runId, lease);
  const [inserted] = await tx
    .insert(researchCandidatesTable)
    .values({
      id: randomUUID(),
      runId,
      sourceKey: candidate.sourceKey,
      title: candidate.title,
      snippet: candidate.snippet,
      discoveryUrl: candidate.url,
      canonicalUrl: candidate.canonicalUrl,
      domain: candidate.domain,
      rawMetadata: candidate.rawMetadata,
    })
    .onConflictDoNothing({
      target: [researchCandidatesTable.runId, researchCandidatesTable.canonicalUrl],
    })
    .returning();
  let row = inserted;
  let isNew = true;
  if (!row) {
    const [existing] = await tx
      .select()
      .from(researchCandidatesTable)
      .where(and(
        eq(researchCandidatesTable.runId, runId),
        eq(researchCandidatesTable.canonicalUrl, candidate.canonicalUrl),
      ))
      .limit(1);
    if (!existing) throw new Error("A discovered candidate could not be recorded.");
    row = existing;
    isNew = false;
  }

  // The discovery write happens before the caller's status skip so that a
  // second provider returning an already-persisted URL still leaves provenance.
  const ready = options.provenanceReady ?? await provenanceSchemaReady(tx);
  const discovery = ready
    ? (await recordCandidateDiscovery(tx, {
        runId,
        candidateId: row.id,
        sourceKey: candidate.sourceKey,
        query: candidate.query ?? null,
        discoveryUrl: candidate.url,
        canonicalUrl: candidate.canonicalUrl,
        rank: candidate.rank ?? null,
        snippet: candidate.snippet,
        observedAt: options.observedAt ?? new Date(),
        rawMetadata: candidate.rawMetadata,
      })).discovery
    : null;

  return { row, isNew, discovery, provenanceReady: ready };
}

export async function ensureCandidate(
  runId: string,
  candidate: NormalizedCandidate,
  lease: JobLease,
  options: { provenanceReady?: boolean; observedAt?: Date } = {},
) {
  return db.transaction((tx) => ensureCandidateInTransaction(tx, runId, candidate, lease, options));
}

async function persistedCountForSource(runId: string, sourceKey: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(researchCandidatesTable)
    .where(and(
      eq(researchCandidatesTable.runId, runId),
      eq(researchCandidatesTable.sourceKey, sourceKey),
      eq(researchCandidatesTable.status, "persisted"),
    ));
  return row?.count ?? 0;
}

async function updateCandidate(
  id: string,
  patch: Partial<typeof researchCandidatesTable.$inferInsert>,
): Promise<void> {
  await db
    .update(researchCandidatesTable)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(researchCandidatesTable.id, id));
}

export type ConditionalPageContext = {
  document: DocumentRow;
  options: SourceFetchOptions;
};

export async function loadConditionalPageContext(canonicalUrl: string): Promise<ConditionalPageContext | null> {
  const [source] = await db.select().from(opportunitySourcesTable)
    .where(and(
      eq(opportunitySourcesTable.url, canonicalUrl),
      eq(opportunitySourcesTable.isActive, true),
    ))
    .orderBy(
      sql`${opportunitySourcesTable.lastConfirmedAt} DESC NULLS LAST`,
      sql`${opportunitySourcesTable.retrievedAt} DESC`,
    )
    .limit(1);
  if (!source) return null;
  const document = source.documentId
    ? await loadDocumentById(db, source.documentId)
    : await loadLatestDocumentForUrl(db, canonicalUrl);
  if (!document || document.canonicalUrl !== canonicalUrl || !document.textExcerpt?.trim()) return null;
  return {
    document,
    options: {
      validators: {
        etag: document.etag ?? null,
        lastModified: document.lastModified ?? null,
      },
      previousPage: {
        finalUrl: document.canonicalUrl,
        title: document.title,
        domain: document.domain,
        retrievedAt: document.retrievedAt,
        textContent: document.textExcerpt,
        links: [],
        publishedAt: document.publishedAt,
        publisherName: document.publisherName ?? null,
        declaredOriginUrl: document.declaredOriginUrl ?? null,
        httpStatus: document.httpStatus,
        contentType: document.contentType,
        etag: document.etag ?? null,
        lastModified: document.lastModified ?? null,
        notModified: false,
      },
    },
  };
}

async function fetchPageWithRetry(
  url: string,
  deadline: number,
  log: Logger,
  adapter: SourceAdapter = createOfficialPageAdapter(),
  options: SourceFetchOptions = {},
): Promise<SourcePageView> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      if (!adapter.fetch) throw new SourceAdapterError("unsupported", "The source has no page fetcher.");
      return await adapter.fetch(url, options);
    } catch (error) {
      const mapped = mapPageError(error);
      const decision = decideJobFailure({
        attempts: attempt,
        maxAttempts: PAGE_FETCH_ATTEMPTS,
        retryable: mapped.retryable,
        retryAfterMs: mapped.retryAfterMs,
      });
      if (decision.action === "fail" || Date.now() + decision.delayMs > deadline) throw mapped;
      log.info({ url, attempt, delayMs: decision.delayMs, code: mapped.code }, "Retrying source page fetch");
      await delay(decision.delayMs);
    }
  }
}

function prioritizedLinks(links: SourcePageView["links"], page: SourcePageView) {
  return [...links].sort((a, b) => {
    const priority = (link: SourcePageView["links"][number]) => {
      let sameHost = 1;
      let applicationLink = 1;
      try {
        sameHost = new URL(link.url).hostname === page.domain ? 0 : 1;
        applicationLink = /\b(?:apply|application|eligib|admission)\b/i.test(`${link.title} ${new URL(link.url).pathname}`) ? 0 : 1;
      } catch {
        // keep the lower priority if the link cannot be parsed
      }
      return sameHost * 2 + applicationLink;
    };
    return priority(a) - priority(b);
  });
}

/**
 * Runs one claimed source job.
 *
 * `deps` replaces only the two network edges — the search provider and the page
 * reader — so a test can drive this function exactly as the worker loop does.
 * Everything else, including the Source Registry lookup whose terms status the
 * publication policy requires, is the production path.
 */
export async function executeSourceJob(
  job: ClaimedResearchJob,
  signal?: AbortSignal,
  deps: { adapter?: SourceAdapter; pageAdapter?: OfficialPageAdapter } = {},
): Promise<void> {
  const log = logger.child({
    component: "research-worker",
    jobId: job.id,
    runId: job.runId,
    jobKind: job.kind,
    sourceKey: job.sourceKey,
    attempt: job.attempts,
  });
  const run = await loadRun(job.runId);
  if (!run || run.status === "cancelled" || run.status === "completed" || run.status === "partial" || run.status === "failed") {
    await markJobCancelled(job.id, job.workerId, "Research run is no longer active.");
    return;
  }
  throwIfLeaseLost(signal);
  await markRunRunning(run.id);

  // Checked once per source job: a missing 0003 migration keeps the legacy
  // path intact instead of failing every write.
  const provenanceReady = await provenanceSchemaReady(db);

  const definition = getSourceDefinition(job.sourceKey);
  if (!definition) {
    throw new SourceAdapterError("validation", `Unknown research source ${job.sourceKey}.`);
  }
  if (!definition.enabled || !isIngestionAllowed(definition)) {
    throw new SourceAdapterError(
      definition.termsStatus === "restricted" ? "terms_restricted" : "validation",
      `${definition.name} is disabled for automated ingestion.`,
    );
  }
  const adapter = deps.adapter ?? createAdapter(definition);
  const config = adapter.validateConfig();
  if (!config.ok) {
    throw new SourceAdapterError("validation", config.reason ?? `${definition.name} is not configured.`);
  }
  const contentTermsStatus = sourceContentTermsStatus(definition);

  const deadline = Math.min(
    new Date(run.queuedAt).getTime() + runTimeoutMs(),
    Date.now() + jobTimeoutMs(),
  );

  await addRunEvent(run.id, RUN_EVENT_KINDS.sourceStarted, `Started ${definition.name}.`, "running", {
    sourceKey: definition.key,
    title: definition.name,
    attempt: job.attempts,
  });

  const queries = selectQueries(run);
  let outcome: SourceSearchOutcome;
  let catalogDiscovery = false;
  if (!adapter.getCapabilities().search && adapter.discover) {
    catalogDiscovery = true;
    const candidates = await adapter.discover();
    outcome = {
      sourceKey: adapter.key,
      status: "ok",
      candidates,
      resultCount: candidates.length,
      error: null,
    };
  } else if (!adapter.getCapabilities().search) {
    throw new SourceAdapterError("validation", `${definition.name} has no supported discovery method.`);
  } else {
    [outcome] = await searchSources([adapter], {
      queries,
      limit: MAX_RESULTS,
      runId: run.id,
      userId: run.userId,
    });
  }
  if (!outcome || outcome.status === "error") {
    const sourceError = outcome?.error;
    throw new SourceAdapterError(
      sourceError?.code ?? "network",
      sourceError?.message ?? `${definition.name} discovery failed.`,
      {
        retryable: sourceError?.retryable ?? true,
        ...(sourceError?.httpStatus != null ? { httpStatus: sourceError.httpStatus } : {}),
        ...(sourceError?.retryAfterMs != null ? { retryAfterMs: sourceError.retryAfterMs } : {}),
      },
    );
  }

  const queue: NormalizedCandidate[] = outcome.candidates
    .map((candidate) => normalizeCandidate(candidate))
    .filter((candidate): candidate is NormalizedCandidate => candidate !== null);
  const visited = new Set<string>();
  const discoveredLinks = new Set<string>();
  const errors: string[] = [];
  let discoveredCandidates = 0;
  let persistedCount = 0;
  let attempts = 0;
  // Fixed official catalogs are already bounded by their adapter; search results keep the smaller query budget.
  const maxCandidates = catalogDiscovery
    ? Math.min(queue.length + MAX_DISCOVERED_LINKS, MAX_CATALOG_CANDIDATES)
    : MAX_RESULTS + MAX_DISCOVERED_LINKS;

  const lease: JobLease = { jobId: job.id, workerId: job.workerId };

  while (queue.length && attempts < maxCandidates) {
    throwIfLeaseLost(signal);
    if (await isRunCancelled(run.id)) {
      await markJobCancelled(job.id, job.workerId, "Research run was cancelled.");
      return;
    }
    if (Date.now() > deadline) {
      throw new SourceAdapterError("timeout", "The research run exceeded its time limit for this source.", {
        retryable: false,
      });
    }
    attempts += 1;
    const discovered = queue.shift()!;
    const candidate = discovered.rawMetadata.internalCatalog === true
      ? { ...discovered, sourceKey: definition.key }
      : discovered;
    if (visited.has(candidate.canonicalUrl)) continue;
    visited.add(candidate.canonicalUrl);

    const { row, isNew, discovery } = await ensureCandidate(run.id, candidate, lease, { provenanceReady });
    if (row.status === "persisted" || row.status === "directory") continue;
    if (isNew) {
      discoveredCandidates += 1;
      await addRunEvent(run.id, RUN_EVENT_KINDS.candidateDiscovered, `Discovered “${candidate.title}”.`, "completed", {
        candidateId: row.id,
        sourceKey: definition.key,
        title: candidate.title,
        url: candidate.url,
        domain: candidate.domain,
      });
    }

    if (candidate.rawMetadata.internalCatalog === true) {
      const opportunityId = candidate.rawMetadata.internalOpportunityId;
      const sourceId = candidate.rawMetadata.internalSourceId;
      if (typeof opportunityId !== "string" || typeof sourceId !== "string") {
        await updateCandidate(row.id, { status: "persist_failed", extractionStatus: "skipped" });
        errors.push(`${candidate.domain}: internal catalog identity is incomplete.`);
        continue;
      }
      try {
        const linked = await linkExistingOpportunity({
          runId: run.id,
          candidate,
          opportunityId,
          sourceId,
          lease,
          candidateId: row.id,
          discoveryId: discovery?.id ?? null,
        });
        if (!linked) {
          await updateCandidate(row.id, { status: "unavailable", extractionStatus: "skipped", lastProcessedAt: new Date() });
          errors.push(`${candidate.domain}: the internal catalog record is no longer publicly accessible.`);
          continue;
        }
        await updateCandidate(row.id, {
          status: "persisted",
          opportunityId: linked.opportunity.id,
          dedupeDecision: "exact_duplicate",
          documentId: linked.source.documentId,
          extractionStatus: "skipped",
          lastProcessedAt: new Date(),
        });
        persistedCount += 1;
        if (!(await isRunCancelled(run.id))) {
          await addRunEvent(
            run.id,
            RUN_EVENT_KINDS.candidatePersisted,
            `Linked the existing public catalog record for “${candidate.title}”.`,
            "completed",
            {
              candidateId: row.id,
              opportunityId: linked.opportunity.id,
              sourceId: linked.source.id,
              linkId: linked.link.id,
              title: candidate.title,
              url: candidate.url,
              domain: candidate.domain,
              sourceKey: definition.key,
              retrievalMethod: "internal_catalog",
              visibility: linked.source.visibility,
              reusePolicy: linked.source.reusePolicy,
            },
          );
        }
      } catch (error) {
        if (error instanceof RunNotWritableError || error instanceof JobLeaseLostError) throw error;
        await updateCandidate(row.id, { status: "persist_failed", extractionStatus: "skipped" });
        errors.push(`${candidate.domain}: the internal catalog record could not be linked.`);
        log.warn({ opportunityId, sourceId }, "Internal catalog record could not be linked");
      }
      continue;
    }

    if (row.status === "persisted" || row.status === "directory") continue;

    let page: SourcePageView;
    let conditional: ConditionalPageContext | null = null;
    try {
      const pageFetcher = typeof adapter.fetch === "function"
        ? adapter
        : deps.pageAdapter ?? createOfficialPageAdapter();
      conditional = provenanceReady
        ? await loadConditionalPageContext(candidate.canonicalUrl)
        : null;
      page = await fetchPageWithRetry(
        candidate.url,
        deadline,
        log,
        pageFetcher,
        conditional?.options ?? {},
      );
    } catch (error) {
      throwIfLeaseLost(signal);
      const mapped = mapPageError(error);
      await updateCandidate(row.id, { status: "fetch_failed" });
      errors.push(`${candidate.domain}: ${mapped.message}`);
      log.info({ url: candidate.url, code: mapped.code }, "Source page was not readable");
      continue;
    }

    let contentUnchanged = page.notModified === true;
    if (!contentUnchanged && conditional) {
      try {
        contentUnchanged = canonicalizeSourceUrl(page.finalUrl) === conditional.document.canonicalUrl
          && contentHash(page.textContent) === conditional.document.contentHash;
      } catch {
        contentUnchanged = false;
      }
    }

    const claimsEnabled = page.extractClaims !== false;
    const pageTermsStatus = claimsEnabled ? contentTermsStatus : definition.termsStatus;
    const classification = classifySourcePage({
      title: page.title || candidate.title,
      url: page.finalUrl,
      text: page.textContent,
      relevantLinkCount: page.links.length,
      discoveredFromDirectory: candidate.rawMetadata.discoveredFromDirectory === true,
    });

    if (classification === "directory") {
      throwIfLeaseLost(signal);
      let directoryDocumentId: string | null = null;
      if (provenanceReady) {
        const directoryTitle = page.title || candidate.title;
        const recorded = await recordDocument(db, {
          canonicalUrl: canonicalizeSourceUrl(page.finalUrl),
          title: directoryTitle,
          domain: page.domain,
          retrievedAt: page.retrievedAt,
          textContent: page.textContent,
          pageKind: detectPageKind({
            classification,
            url: page.finalUrl,
            title: directoryTitle,
            text: page.textContent,
          }),
          publishedAt: page.publishedAt ?? null,
          httpStatus: page.httpStatus ?? null,
          contentType: page.contentType ?? null,
          etag: page.etag ?? null,
          lastModified: page.lastModified ?? null,
          extractionVersion: CLAIM_EXTRACTOR_VERSION,
          declaredOriginUrl: page.declaredOriginUrl ?? null,
        });
        directoryDocumentId = recorded.document.id;
      }
      await updateCandidate(row.id, {
        status: "directory",
        documentId: directoryDocumentId,
        extractionStatus: provenanceReady ? "directory_page" : "skipped",
        lastProcessedAt: page.retrievedAt,
      });
      let queued = 0;
      for (const link of prioritizedLinks(page.links, page)) {
        if (discoveredLinks.size >= MAX_DISCOVERED_LINKS) break;
        const normalized = normalizeCandidate({
          title: link.title,
          url: link.url,
          snippet: "",
          domain: link.domain,
          sourceKey: definition.key,
          rawMetadata: { discoveredFromDirectory: true, directoryUrl: page.finalUrl },
        });
        if (!normalized || visited.has(normalized.canonicalUrl) || discoveredLinks.has(normalized.canonicalUrl)) continue;
        discoveredLinks.add(normalized.canonicalUrl);
        if (provenanceReady) {
          await recordCandidateDiscovery(db, {
            runId: run.id,
            sourceKey: definition.key,
            discoveryUrl: normalized.url,
            canonicalUrl: normalized.canonicalUrl,
            snippet: null,
            observedAt: page.retrievedAt,
            rawMetadata: { discoveredFromDirectory: true, directoryUrl: page.finalUrl },
          });
        }
        queue.push(normalized);
        queued += 1;
      }
      if (queued) {
        await addRunEvent(
          run.id,
          RUN_EVENT_KINDS.candidateDiscovered,
          `Queued ${queued} program link${queued === 1 ? "" : "s"} from a directory page.`,
          "completed",
          { directoryUrl: page.finalUrl, discoveredLinkCount: queued, sourceKey: definition.key, found: queued },
        );
      }
      continue;
    }

    try {
      throwIfLeaseLost(signal);
      if (await isRunCancelled(run.id)) {
        await markJobCancelled(job.id, job.workerId, "Research run was cancelled.");
        return;
      }
      const excerpt = page.textContent.slice(0, DOCUMENT_EXCERPT_LIMIT);
      const currentCycle = detectCurrentCycle(`${page.title} ${page.textContent.slice(0, 8_000)}`, page.retrievedAt).state;
      const modelExtraction = provenanceReady && claimsEnabled && !contentUnchanged
        ? await extractModelAssistedClaims({
            documentText: excerpt,
            observedAt: page.retrievedAt,
            currentCycle,
            structuredData: page.structuredData,
          })
        : {
            status: "skipped" as const,
            reason: !claimsEnabled
              ? "The source adapter supplies metadata only."
              : contentUnchanged
                ? "The fetched content matches the stored document."
                : "Provenance schema is unavailable.",
            model: null,
            results: [],
          };
      throwIfLeaseLost(signal);
      const bundle = await persistSourceBundle(() => persistSourcePage({
        runId: run.id,
        candidate,
        page,
        classification,
        retrievalMethod: candidateRetrievalMethod(candidate.rawMetadata),
        lease,
        candidateId: row.id,
        discoveryId: discovery?.id ?? null,
        sourceKey: definition.key,
        provenance: {
          pageKind: page.pageKind ?? detectPageKind({
            classification,
            url: page.finalUrl,
            title: page.title || candidate.title,
            text: page.textContent,
          }),
          publisherName: page.publisherName ?? null,
          publishedAt: page.publishedAt ?? null,
          declaredOriginUrl: page.declaredOriginUrl ?? null,
          httpStatus: page.httpStatus ?? null,
          contentType: page.contentType ?? null,
          termsStatus: pageTermsStatus,
          ...(definition.reusePolicy ? { reusePolicy: definition.reusePolicy } : {}),
          currentCycle,
          structuredData: page.structuredData,
          extractClaims: claimsEnabled,
          modelClaimResults: modelExtraction.results,
        },
      }));
      await updateCandidate(row.id, {
        status: "persisted",
        opportunityId: bundle.opportunity.id,
        dedupeDecision: bundle.duplicateLevel,
        documentId: bundle.document?.id ?? null,
        extractionStatus: !claimsEnabled
          ? "skipped"
          : contentUnchanged
            ? "unchanged"
            : bundle.provenance.enabled
              ? (bundle.provenance.claimsAccepted > 0 ? "extracted" : "no_claims")
              : "skipped",
        lastProcessedAt: page.retrievedAt,
      });
      persistedCount += 1;
      if (!(await isRunCancelled(run.id))) {
        await addRunEvent(
          run.id,
          RUN_EVENT_KINDS.candidatePersisted,
          `Saved the retrieved source page and its excerpt for “${page.title || candidate.title}”. Official status and opportunity facts remain unverified.`,
          "completed",
          {
            candidateId: row.id,
            opportunityId: bundle.opportunity.id,
            title: page.title || candidate.title,
            sourceId: bundle.source.id,
            linkId: bundle.link?.id ?? null,
            url: candidate.url,
            domain: page.domain,
            sourceKey: definition.key,
            sourceRole: "discovery",
            duplicateLevel: bundle.duplicateLevel,
            contentUnchanged,
            httpStatus: page.httpStatus ?? null,
            provenanceEnabled: bundle.provenance.enabled,
            documentId: bundle.provenance.documentId,
            authority: bundle.provenance.authority,
            authorityRule: bundle.provenance.authorityRule,
            independenceStatus: bundle.provenance.independenceStatus,
            claimsAccepted: bundle.provenance.claimsAccepted,
            claimsAmbiguous: bundle.provenance.claimsAmbiguous,
            claimsRejected: bundle.provenance.claimsRejected,
            claimsSuperseded: bundle.provenance.claimsSuperseded,
            aiExtraction: {
              status: modelExtraction.status,
              reason: modelExtraction.reason,
              model: modelExtraction.model,
            },
            visibility: bundle.source.visibility,
            reusePolicy: bundle.source.reusePolicy,
            termsStatus: pageTermsStatus,
            publicationRule: bundle.provenance.publication?.ruleId ?? null,
            publicationReason: bundle.provenance.publication?.reason ?? null,
            publicationPolicy: bundle.provenance.publication?.policyVersion ?? null,
            publicationGranted: bundle.provenance.publication?.granted ?? false,
          },
        );
      }
    } catch (error) {
      if (error instanceof RunNotWritableError || error instanceof JobLeaseLostError) throw error;
      const message = error instanceof SourcePersistenceError
        ? error.message
        : "Retrieved source content could not be persisted.";
      await updateCandidate(row.id, { status: "persist_failed" });
      errors.push(`${page.domain}: ${message}`);
      log.warn({ url: candidate.url }, "Source page could not be persisted");
    }
  }

  if (errors.length) {
    const summary = summarizeErrors(errors);
    if (summary) {
      await db
        .update(researchJobsTable)
        .set({ lastError: summary, updatedAt: new Date() })
        .where(and(
          eq(researchJobsTable.id, job.id),
          eq(researchJobsTable.status, "processing"),
          eq(researchJobsTable.lockedBy, job.workerId),
        ));
    }
  }

  throwIfLeaseLost(signal);
  const completed = await markJobCompleted(job.id, job.workerId);
  if (completed) {
    const persistedTotal = await persistedCountForSource(run.id, definition.key);
    await addRunEvent(
      run.id,
      RUN_EVENT_KINDS.sourceCompleted,
      errors.length
        ? `Finished ${definition.name} with ${persistedTotal} saved record${persistedTotal === 1 ? "" : "s"} and ${errors.length} failed page${errors.length === 1 ? "" : "s"}.`
        : `Finished ${definition.name}. ${persistedTotal} opportunity record${persistedTotal === 1 ? "" : "s"} saved from retrieved sources.`,
      errors.length ? "partial" : "completed",
      {
        sourceKey: definition.key,
        title: definition.name,
        discoveredCandidates,
        persistedCount: persistedTotal,
        errorCount: errors.length,
        resultCount: outcome.resultCount,
        found: discoveredCandidates,
        saved: persistedTotal,
        errors: errors.length,
      },
    );
  }
  await recordSourceHealth(definition, { ok: true });
  log.info({ discoveredCandidates, persistedCount, errorCount: errors.length }, "Source job finished");
}
