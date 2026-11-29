import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  factClaimsTable,
  opportunityEligibilityTable,
  opportunityRequirementsTable,
  opportunitySourcesTable,
  opportunitiesTable,
  sourceDocumentsTable,
} from "@workspace/db";
import {
  authorityRank,
  evaluateFactAuthority,
  isOfficialAuthority,
  type AuthorityRuleId,
  type AuthorityTier,
} from "./authority.ts";
import { corroborationCountsByClaim } from "./independence.ts";
import { FACT_KEYS, normalizeCurrency, normalizeIsoDate } from "./claims.ts";
import { provenanceHardeningReady, type ProvenanceExecutor } from "./repository.ts";

/**
 * Which facts a page states is settled by `fact_claims`; which of them the
 * product may show on the shared `opportunities` row is settled here. This is the
 * only writer that promotes a current claim onto those columns, so matching,
 * filters and the detail page read exactly the values the trust layer agreed on.
 *
 * Nothing is extracted, normalized, or judged here. Whether a fact may be used at
 * all is decided solely by `evaluateFactAuthority`; this module only maps the
 * facts it admits onto columns and refuses to invent a value for anything else.
 */

export type ProjectedFact = {
  factKey: string;
  normalizedValue: string;
  claimId: string;
  sourceId: string;
  authority: AuthorityTier;
  officialSupport: boolean;
  corroborationCount: number;
  lastConfirmedAt: Date;
  observedAt: Date;
};

export type FactSuppression = {
  /** Claims whose source is `run_private`: the opportunity may not show them. */
  privacy: number;
  /** Claims from a `link_only` source: no content may be reproduced at all. */
  reuse: number;
  /** Superseded, rejected, ambiguous, or from a source that went inactive. */
  lifecycle: number;
  /** `evaluateFactAuthority` returned `fact_not_supported` for the fact. */
  notStated: number;
  /** `evaluateFactAuthority` returned `out_of_cycle` for a time-sensitive fact. */
  outOfCycle: number;
};

export type FactProjection = {
  /** True when at least one projected column or child row changed. */
  applied: boolean;
  /** Every column this projection stands behind, changed or not. */
  written: Record<string, unknown>;
  /** Columns reset to unknown because their only support was withdrawn. */
  cleared: string[];
  /** Fact keys whose surviving claims state irreconcilable values. */
  conflicts: string[];
  facts: ProjectedFact[];
  suppressed: FactSuppression;
  requirementsWritten: number;
  eligibilityWritten: number;
};

type ClaimRow = {
  id: string;
  factKey: string;
  normalizedValue: string | null;
  valueHash: string | null;
  valueText: string | null;
  originalValue: string | null;
  currency: string | null;
  claimStatus: string;
  supersededAt: Date | null;
  lastConfirmedAt: Date;
  observedAt: Date;
  sourceId: string;
  sourceAuthority: string | null;
  reusePolicy: string;
  visibility: string;
  isActive: boolean;
  independenceStatus: string;
  independenceGroup: string | null;
  cycleState: string | null;
};

type OpportunityPatch = Partial<typeof opportunitiesTable.$inferInsert>;

/**
 * A superseded or rejected claim was withdrawn by its source or by validation, an
 * `ambiguous` one has no value at all, and a source that has gone inactive no
 * longer speaks for the opportunity.
 */
function isWithdrawn(row: ClaimRow): boolean {
  return Boolean(row.supersededAt)
    || row.claimStatus === "rejected"
    || row.claimStatus === "ambiguous"
    || !row.isActive;
}

/**
 * Nothing may be reproduced out of a `link_only` source — the same reuse rule the
 * evidence read model enforces in SQL — and a `run_private` source is visible
 * only to the run that fetched it, so neither may put a value on a row other
 * users can reach. `derived` claims are not blocked here: they corroborate a
 * stated value, and `evaluateFactAuthority` is what denies them a fact of their
 * own.
 */
function isUnshareable(row: ClaimRow): boolean {
  return row.reusePolicy === "link_only" || row.visibility !== "public";
}

function currentCycleOf(row: ClaimRow): boolean | "undated" | "unknown" {
  if (row.cycleState === "current") return true;
  if (row.cycleState === "undated") return "undated";
  return "unknown";
}

/**
 * The stored page tier is not the tier of a fact. Both gates — explicit support
 * and, for a time-sensitive key, the current cycle — are the ones the read model
 * already applies, and they are applied here by calling the same function rather
 * than restating them.
 */
function factAuthorityOf(row: ClaimRow): {
  tier: AuthorityTier;
  usable: boolean;
  ruleId: AuthorityRuleId;
} {
  const evaluation = evaluateFactAuthority({
    authority: (row.sourceAuthority ?? "unknown") as AuthorityTier,
    factKey: row.factKey,
    factExplicitlySupported: row.claimStatus === "stated",
    currentCycle: currentCycleOf(row),
  });
  return {
    tier: evaluation.authority,
    ruleId: evaluation.ruleId,
    usable: evaluation.ruleId === "fact_supported_by_source",
  };
}

function deadlineTime(value: string): Date | null {
  const iso = normalizeIsoDate(value);
  if (!iso) return null;
  // A date-only deadline closes at Asia/Almaty (UTC+5) end-of-day.
  const date = new Date(`${iso}T23:59:59.999+05:00`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function listOf(value: string): string[] {
  const items = value.split(",").map((item) => item.trim()).filter(Boolean);
  return items.length ? [...new Set(items)].sort() : [];
}

function integerOf(value: string): number | null {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return parsed <= 130 ? parsed : null;
}

function amountOf(value: string): string | null {
  return /^\d+\.\d{2}$/.test(value) ? value : null;
}

function booleanOf(value: string): boolean | null {
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

function urlOf(value: string): string | null {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? value : null;
  } catch {
    return null;
  }
}

/** `cost.amount_total` also carries the currency the same sentence stated. */
function currencyOf(row: ClaimRow): string | null {
  return row.currency ? normalizeCurrency(row.currency) : null;
}

/**
 * One canonical string per value, so a column can be compared with the claim it
 * may or may not have come from, whatever the column type is.
 */
function keyOf(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.join(",");
  return String(value);
}

function compareFacts(left: ProjectedFact, right: ProjectedFact): number {
  const authority = authorityRank(right.authority) - authorityRank(left.authority);
  if (authority !== 0) return authority;
  const corroboration = right.corroborationCount - left.corroborationCount;
  if (corroboration !== 0) return corroboration;
  const observed = left.observedAt.getTime() - right.observedAt.getTime();
  if (observed !== 0) return observed;
  return left.claimId < right.claimId ? -1 : left.claimId > right.claimId ? 1 : 0;
}

/**
 * Best value per fact key, ranked the way evidence is already ranked: strongest
 * fact-level authority, then the value backed by more independent publishers,
 * then the oldest observation. Two different values that tie on both are a real
 * contradiction, so neither is chosen and the key is reported as a conflict.
 */
function selectFacts(shareable: ClaimRow[]): {
  selected: Map<string, ProjectedFact>;
  conflicts: Set<string>;
  notStated: number;
  outOfCycle: number;
} {
  const corroborations = corroborationCountsByClaim(shareable.map((row) => ({
    id: row.id,
    factKey: row.factKey,
    valueHash: row.valueHash ?? "",
    independenceStatus: row.independenceStatus,
    independenceGroup: row.independenceGroup,
  })));

  const byKey = new Map<string, ProjectedFact[]>();
  let notStated = 0;
  let outOfCycle = 0;
  for (const row of shareable) {
    const authority = factAuthorityOf(row);
    if (!authority.usable) {
      if (authority.ruleId === "out_of_cycle") outOfCycle += 1;
      else notStated += 1;
      continue;
    }
    const fact: ProjectedFact = {
      factKey: row.factKey,
      normalizedValue: row.normalizedValue as string,
      claimId: row.id,
      sourceId: row.sourceId,
      authority: authority.tier,
      officialSupport: isOfficialAuthority(authority.tier),
      corroborationCount: corroborations.get(row.id) ?? 0,
      lastConfirmedAt: row.lastConfirmedAt,
      observedAt: row.observedAt,
    };
    const list = byKey.get(row.factKey) ?? [];
    list.push(fact);
    byKey.set(row.factKey, list);
  }

  const selected = new Map<string, ProjectedFact>();
  const conflicts = new Set<string>();
  for (const [factKey, list] of byKey) {
    const ordered = [...list].sort(compareFacts);
    const best = ordered[0];
    if (!best) continue;
    const tied = ordered.some((fact) =>
      fact.normalizedValue !== best.normalizedValue
      && authorityRank(fact.authority) === authorityRank(best.authority)
      && fact.corroborationCount === best.corroborationCount,
    );
    if (tied) {
      conflicts.add(factKey);
      continue;
    }
    selected.set(factKey, best);
  }
  return { selected, conflicts, notStated, outOfCycle };
}

type Target = {
  column: keyof OpportunityPatch;
  /** Preferred first: an eligibility statement beats a bare location listing. */
  factKeys: readonly string[];
  /** What the column holds when the fact is genuinely unknown. */
  unknown: unknown;
  parse: (row: ClaimRow) => unknown;
};

const TARGETS: readonly Target[] = [
  { column: "deadline", factKeys: ["deadline"], unknown: null, parse: (row) => deadlineTime(row.normalizedValue ?? "") },
  { column: "applicationUrl", factKeys: ["application.url"], unknown: null, parse: (row) => urlOf(row.normalizedValue ?? "") },
  { column: "organizerWebsite", factKeys: ["organizer.website"], unknown: null, parse: (row) => urlOf(row.normalizedValue ?? "") },
  { column: "costAmount", factKeys: ["cost.amount_total"], unknown: null, parse: (row) => amountOf(row.normalizedValue ?? "") },
  // A stated amount arrives with the currency the same claim carries, so an
  // explicit `cost.currency` fact wins but a fee claim alone is enough.
  { column: "costCurrency", factKeys: ["cost.currency", "cost.amount_total"], unknown: null, parse: (row) => normalizeCurrency(row.normalizedValue ?? "") ?? currencyOf(row) },
  { column: "isFree", factKeys: ["cost.is_free"], unknown: null, parse: (row) => booleanOf(row.normalizedValue ?? "") },
  { column: "countries", factKeys: ["eligibility.countries", "location.countries"], unknown: [], parse: (row) => listOf(row.normalizedValue ?? "") },
  { column: "fields", factKeys: ["eligibility.fields"], unknown: [], parse: (row) => listOf(row.normalizedValue ?? "") },
  { column: "languages", factKeys: ["eligibility.languages"], unknown: [], parse: (row) => listOf(row.normalizedValue ?? "") },
  { column: "ageMin", factKeys: ["eligibility.age_min"], unknown: null, parse: (row) => integerOf(row.normalizedValue ?? "") },
  { column: "ageMax", factKeys: ["eligibility.age_max"], unknown: null, parse: (row) => integerOf(row.normalizedValue ?? "") },
];

const REQUIREMENT_PREFIX = "requirements.";
const EDUCATION_FACT_KEY = "eligibility.education";

/**
 * Derived from the mapping above, so which facts decide the eligibility state
 * cannot drift away from which facts are actually written.
 */
const ELIGIBILITY_FACT_KEYS: readonly string[] = TARGETS
  .filter((target) => ["countries", "fields", "languages", "ageMin", "ageMax"].includes(target.column as string))
  .flatMap((target) => [...target.factKeys])
  .concat([EDUCATION_FACT_KEY]);

/**
 * Fact keys with no column here are not overlooked. `description`, `official.url`
 * and `organizer.name` are the three fields ingestion already writes from the
 * retrieved page itself — a longer text, the URL actually fetched, and the
 * identity key duplicate resolution matches on, which no claim may rewrite. The
 * rest have nowhere to go in the current schema.
 */
const UNPROJECTED_REASONS: Record<string, string> = {
  description: "opportunities.description holds the full retrieved text; a claim is an excerpt of it.",
  "official.url": "opportunities.official_url is the URL actually fetched and is what the source row cites.",
  "organizer.name": "Part of the duplicate-identity key; rewriting it would move an opportunity between identities.",
  "cost.amount_per_year": "cost_amount is a total, so a per-year figure would be the wrong number.",
  "cost.amount_per_month": "cost_amount is a total, so a per-month figure would be the wrong number.",
  "location.city": "opportunities has no city column.",
  "location.mode": "opportunities has no mode column; countries carries the location facts that do.",
};

const PROJECTED_FACT_KEYS: readonly string[] = [
  ...new Set(TARGETS.flatMap((target) => [...target.factKeys]).concat([EDUCATION_FACT_KEY])),
];

/** Every key in the existing claim contract, and why it is not mapped. */
export const NON_PROJECTED_FACT_KEYS: Record<string, string> = Object.fromEntries(
  [...FACT_KEYS]
    .filter((factKey) => !PROJECTED_FACT_KEYS.includes(factKey))
    .map((factKey) => [factKey, UNPROJECTED_REASONS[factKey] ?? "No supporting column on opportunities."]),
);

export const PROJECTED_FACT_KEY_LIST: readonly string[] = PROJECTED_FACT_KEYS;
export const ELIGIBILITY_FACT_KEY_LIST: readonly string[] = ELIGIBILITY_FACT_KEYS;

async function loadClaims(
  executor: ProvenanceExecutor,
  opportunityId: string,
  hardened: boolean,
): Promise<ClaimRow[]> {
  const columns = {
    id: factClaimsTable.id,
    factKey: factClaimsTable.factKey,
    normalizedValue: factClaimsTable.normalizedValue,
    valueHash: factClaimsTable.valueHash,
    valueText: factClaimsTable.valueText,
    originalValue: factClaimsTable.originalValue,
    currency: factClaimsTable.currency,
    claimStatus: factClaimsTable.claimStatus,
    supersededAt: factClaimsTable.supersededAt,
    lastConfirmedAt: factClaimsTable.lastConfirmedAt,
    observedAt: factClaimsTable.observedAt,
    sourceId: opportunitySourcesTable.id,
    sourceAuthority: opportunitySourcesTable.authority,
    reusePolicy: opportunitySourcesTable.reusePolicy,
    visibility: opportunitySourcesTable.visibility,
    isActive: opportunitySourcesTable.isActive,
    independenceStatus: opportunitySourcesTable.independenceStatus,
    independenceGroup: opportunitySourcesTable.independenceGroup,
  };
  const rows = hardened
    ? await executor
      .select({ ...columns, cycleState: sourceDocumentsTable.cycleState })
      .from(factClaimsTable)
      .innerJoin(opportunitySourcesTable, eq(opportunitySourcesTable.id, factClaimsTable.sourceId))
      .innerJoin(sourceDocumentsTable, eq(sourceDocumentsTable.id, factClaimsTable.documentId))
      .where(eq(factClaimsTable.opportunityId, opportunityId))
    // Without the 0004 column the stored cycle is unknowable, so `evaluateFactAuthority`
    // refuses every time-sensitive fact and nothing is invented for one.
    : await executor
      .select({ ...columns, cycleState: sql<string | null>`null` })
      .from(factClaimsTable)
      .innerJoin(opportunitySourcesTable, eq(opportunitySourcesTable.id, factClaimsTable.sourceId))
      .innerJoin(sourceDocumentsTable, eq(sourceDocumentsTable.id, factClaimsTable.documentId))
      .where(eq(factClaimsTable.opportunityId, opportunityId));
  return rows as ClaimRow[];
}

/**
 * Requirements and the education criterion have no scalar column, so they live in
 * their own child tables. Rows are matched by label or criterion and never
 * deleted, so an unsupported requirement simply stops being written and history
 * stays intact.
 */
async function syncChildRows(input: {
  executor: ProvenanceExecutor;
  opportunityId: string;
  live: ClaimRow[];
  selected: Map<string, ProjectedFact>;
}): Promise<{ requirementsWritten: number; eligibilityWritten: number }> {
  const { executor, opportunityId, selected } = input;
  const rowById = new Map(input.live.map((row) => [row.id, row]));
  let requirementsWritten = 0;
  let eligibilityWritten = 0;

  const wanted = [...selected.entries()]
    .filter(([factKey]) => factKey.startsWith(REQUIREMENT_PREFIX))
    .map(([factKey, fact]) => {
      const label = factKey.slice(REQUIREMENT_PREFIX.length).replace(/[-_]+/g, " ").trim();
      const row = rowById.get(fact.claimId);
      const description = fact.normalizedValue || row?.valueText || row?.originalValue;
      return label && description ? { label, description } : null;
    })
    .filter((item): item is { label: string; description: string } => item !== null)
    .sort((left, right) => (left.label < right.label ? -1 : left.label > right.label ? 1 : 0));

  if (wanted.length) {
    const existing = await executor
      .select({ id: opportunityRequirementsTable.id, label: opportunityRequirementsTable.label })
      .from(opportunityRequirementsTable)
      .where(eq(opportunityRequirementsTable.opportunityId, opportunityId));
    const ids = new Map(existing.map((row) => [row.label, row.id]));
    for (const item of wanted) {
      const id = ids.get(item.label);
      if (id) {
        const changed = await executor
          .update(opportunityRequirementsTable)
          .set({ description: item.description })
          .where(and(
            eq(opportunityRequirementsTable.id, id),
            sql`${opportunityRequirementsTable.description} is distinct from ${item.description}`,
          ))
          .returning({ id: opportunityRequirementsTable.id });
        if (changed.length) requirementsWritten += 1;
        continue;
      }
      await executor.insert(opportunityRequirementsTable).values({
        id: randomUUID(),
        opportunityId,
        label: item.label,
        description: item.description,
        // Stating a requirement does not state that it is mandatory.
        isMandatory: false,
        evidenceIds: [],
      });
      requirementsWritten += 1;
    }
  }

  const education = selected.get(EDUCATION_FACT_KEY);
  if (education) {
    const [existing] = await executor
      .select({ id: opportunityEligibilityTable.id, explanation: opportunityEligibilityTable.explanation })
      .from(opportunityEligibilityTable)
      .where(and(
        eq(opportunityEligibilityTable.opportunityId, opportunityId),
        eq(opportunityEligibilityTable.criterion, EDUCATION_FACT_KEY.slice("eligibility.".length)),
      ))
      .limit(1);
    if (existing) {
      if (existing.explanation !== education.normalizedValue) {
        await executor
          .update(opportunityEligibilityTable)
          .set({ explanation: education.normalizedValue })
          .where(eq(opportunityEligibilityTable.id, existing.id));
        eligibilityWritten += 1;
      }
    } else {
      await executor.insert(opportunityEligibilityTable).values({
        id: randomUUID(),
        opportunityId,
        criterion: EDUCATION_FACT_KEY.slice("eligibility.".length),
        // Whether a given user meets a stated criterion is never this pipeline's
        // judgement.
        status: "unknown",
        explanation: education.normalizedValue,
        evidenceIds: [],
      });
      eligibilityWritten += 1;
    }
  }

  return { requirementsWritten, eligibilityWritten };
}

/**
 * Recomputes every projected column from the opportunity's whole claim set, so
 * the result depends only on stored facts and not on which run happened to
 * trigger it, and a re-run with unchanged claims writes nothing.
 */
export async function projectOpportunityFacts(
  executor: ProvenanceExecutor,
  opportunityId: string,
): Promise<FactProjection> {
  const [current] = await executor
    .select()
    .from(opportunitiesTable)
    .where(eq(opportunitiesTable.id, opportunityId))
    .limit(1);
  if (!current) {
    return {
      applied: false, written: {}, cleared: [], conflicts: [], facts: [],
      suppressed: { privacy: 0, reuse: 0, lifecycle: 0, notStated: 0, outOfCycle: 0 },
      requirementsWritten: 0, eligibilityWritten: 0,
    };
  }

  const hardened = await provenanceHardeningReady(executor);
  const rows = await loadClaims(executor, opportunityId, hardened);

  const suppressed: FactSuppression = { privacy: 0, reuse: 0, lifecycle: 0, notStated: 0, outOfCycle: 0 };
  const live: ClaimRow[] = [];
  for (const row of rows) {
    if (!row.normalizedValue) continue;
    if (isWithdrawn(row)) suppressed.lifecycle += 1;
    else if (row.reusePolicy === "link_only") suppressed.reuse += 1;
    else if (row.visibility !== "public") suppressed.privacy += 1;
    else live.push(row);
  }

  const { selected, conflicts, notStated, outOfCycle } = selectFacts(live);
  suppressed.notStated = notStated;
  suppressed.outOfCycle = outOfCycle;
  const rowById = new Map(live.map((row) => [row.id, row]));
  /**
   * Every stated value this claim set no longer puts on the row: withdrawn,
   * unshareable, beaten by a better-supported value, or admitted no authority.
   */
  const chosenIds = new Set([...selected.values()].map((fact) => fact.claimId));
  const unchosen = rows.filter((row) => row.normalizedValue && !chosenIds.has(row.id));

  const patch: OpportunityPatch = {};
  const written: Record<string, unknown> = {};
  const cleared: string[] = [];
  /** Column-supporting facts, which is what the status fields describe. */
  const supported = new Map<string, ProjectedFact>();

  const setValue = (column: keyof OpportunityPatch, value: unknown, fact: ProjectedFact) => {
    supported.set(column, fact);
    written[column] = value;
    if (keyOf((current as Record<string, unknown>)[column]) === keyOf(value)) return;
    patch[column] = value as never;
  };

  /**
   * Absence of a value is never a reason to overwrite. A column is reset only
   * when the row still shows a value these very claims supplied and have now
   * withdrawn, so an unrelated or manually set value is left alone.
   */
  const resetIfWithdrawn = (target: Target) => {
    const stale = new Set(
      unchosen
        .filter((row) => target.factKeys.includes(row.factKey))
        .map((row) => keyOf(target.parse(row))),
    );
    const existing = keyOf((current as Record<string, unknown>)[target.column]);
    if (existing === null || !stale.has(existing)) return;
    patch[target.column] = target.unknown as never;
    written[target.column] = target.unknown;
    cleared.push(target.column as string);
  };

  for (const target of TARGETS) {
    const chosen = target.factKeys
      .map((factKey) => selected.get(factKey))
      .find((fact): fact is ProjectedFact => fact !== undefined);
    const row = chosen ? rowById.get(chosen.claimId) : undefined;
    const value = row ? target.parse(row) : null;
    if (chosen && value != null && (!Array.isArray(value) || value.length > 0)) {
      setValue(target.column, value, chosen);
      continue;
    }
    // A contested fact supports nothing, so the column falls through to the same
    // withdrawal path as a value its own claims have retracted: it is cleared
    // only when it was one of the two values on offer, never a value from elsewhere.
    resetIfWithdrawn(target);
  }

  /**
   * Stand down from a column the surviving claims cannot both hold, without
   * writing a no-op: re-running an unchanged claim set must stay inert.
   */
  const abandon = (column: keyof OpportunityPatch) => {
    delete patch[column];
    supported.delete(column);
    written[column] = null;
    if ((current as Record<string, unknown>)[column] != null) {
      patch[column] = null as never;
      cleared.push(column as string);
    }
  };

  // A range that excludes itself is not a range, so neither end is shown.
  const ageMin = "ageMin" in patch ? patch.ageMin : current.ageMin;
  const ageMax = "ageMax" in patch ? patch.ageMax : current.ageMax;
  if (ageMin != null && ageMax != null && ageMin > ageMax) {
    for (const column of ["ageMin", "ageMax"] as const) abandon(column);
    conflicts.add("eligibility.age_min/eligibility.age_max");
  }

  // A page that calls the programme free and states a fee in the same breath
  // contradicts itself, so neither figure nor "free" is put on the row.
  if (supported.get("isFree")?.normalizedValue === "true" && supported.get("costAmount")) {
    for (const column of ["isFree", "costAmount", "costCurrency"] as const) abandon(column);
    conflicts.add("cost.is_free/cost.amount_total");
  }

  const child = await syncChildRows({ executor, opportunityId, live, selected });

  const materialized = [...supported.values()];
  const official = materialized.filter((fact) => fact.officialSupport);
  // Education lands in its own child row, so it is eligibility support even
  // though no scalar column carries it.
  const educationFact = selected.get(EDUCATION_FACT_KEY);
  const eligibilitySupport = [
    ...materialized.filter((fact) => ELIGIBILITY_FACT_KEYS.includes(fact.factKey)),
    ...(educationFact ? [educationFact] : []),
  ];
  const deadlineSupport = supported.get("deadline");

  // Discovery or third-party corroboration never upgrades a verification state;
  // only an organizer-controlled page can, and never for a fact it does not state.
  if (eligibilitySupport.length > 0) {
    const status = eligibilitySupport.every((fact) => fact.officialSupport) ? "verified" : "unverified";
    if (current.eligibilityStatus !== status) patch.eligibilityStatus = status;
  }
  if (deadlineSupport?.officialSupport) {
    const closing = patch.deadline instanceof Date
      ? patch.deadline
      : (current.deadline ?? null);
    if (closing) {
      const status = closing.getTime() >= Date.now() ? "open" : "closed";
      if (current.availabilityStatus !== status) patch.availabilityStatus = status;
      if (current.deadlineType !== "exact") patch.deadlineType = "exact";
    }
  } else if (cleared.includes("deadline")) {
    // "exact" was only ever a restatement of the date that has now gone.
    if (current.deadlineType === "exact") patch.deadlineType = "unknown";
    if (current.availabilityStatus !== "unverified") patch.availabilityStatus = "unverified";
  }

  const provenanceStatus = official.length
    ? "official_supported"
    : materialized.length
      ? "third_party_supported"
      : "discovery_only";
  if (current.provenanceStatus !== provenanceStatus) patch.provenanceStatus = provenanceStatus;

  // Only an organizer-controlled confirmation counts as verification, and it is
  // the claim's own confirmation time, never the time this projection ran.
  if (official.length) {
    const latest = official.reduce((max, fact) => Math.max(max, fact.lastConfirmedAt.getTime()), 0);
    const verifiedAt = new Date(latest);
    if (!current.lastVerifiedAt || current.lastVerifiedAt.getTime() !== verifiedAt.getTime()) {
      patch.lastVerifiedAt = verifiedAt;
    }
  }

  if (Object.keys(patch).length) {
    patch.lastReconciledAt = new Date();
    await executor
      .update(opportunitiesTable)
      .set(patch)
      .where(eq(opportunitiesTable.id, opportunityId));
  }

  return {
    applied: Object.keys(patch).length > 0 || child.requirementsWritten + child.eligibilityWritten > 0,
    written,
    cleared,
    conflicts: [...conflicts].sort(),
    facts: [...selected.values()].sort((a, b) => (a.factKey < b.factKey ? -1 : a.factKey > b.factKey ? 1 : 0)),
    suppressed,
    requirementsWritten: child.requirementsWritten,
    eligibilityWritten: child.eligibilityWritten,
  };
}

/**
 * Locks the opportunity row first, so two runs that both reach one opportunity
 * cannot each compute a patch from their own view of the claims and lose the
 * other's write.
 */
export async function projectOpportunityFactsLocked(
  executor: ProvenanceExecutor,
  opportunityId: string,
): Promise<FactProjection> {
  await executor.execute(sql`select id from ${opportunitiesTable} where id = ${opportunityId} for update`);
  return projectOpportunityFacts(executor, opportunityId);
}
