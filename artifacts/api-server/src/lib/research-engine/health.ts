import { db, sourceRegistryTable } from "@workspace/db";
import { logger } from "../logger.ts";
import { sanitizeErrorMessage } from "./policy.ts";
import type { SourceDefinition } from "../sources/types.ts";

export async function recordSourceHealth(
  definition: SourceDefinition,
  outcome: { ok: boolean; error?: string },
): Promise<void> {
  const now = new Date();
  const base = {
    sourceKey: definition.key,
    name: definition.name,
    sourceType: definition.sourceType,
    baseUrl: definition.baseUrl,
    adapterKey: definition.adapterKey,
    enabled: definition.enabled,
    capabilities: definition.capabilities as Record<string, boolean>,
    rateLimit: definition.rateLimit as unknown as Record<string, number>,
    timeoutMs: definition.timeoutMs,
    termsStatus: definition.termsStatus,
    updatedAt: now,
  };
  try {
    if (outcome.ok) {
      await db
        .insert(sourceRegistryTable)
        .values({ ...base, status: "healthy", lastSuccessAt: now })
        .onConflictDoUpdate({
          target: sourceRegistryTable.sourceKey,
          set: { ...base, status: "healthy", lastSuccessAt: now, lastError: null },
        });
    } else {
      await db
        .insert(sourceRegistryTable)
        .values({
          ...base,
          status: "degraded",
          lastFailureAt: now,
          lastError: sanitizeErrorMessage(outcome.error ?? "Source request failed."),
        })
        .onConflictDoUpdate({
          target: sourceRegistryTable.sourceKey,
          set: {
            ...base,
            status: "degraded",
            lastFailureAt: now,
            lastError: sanitizeErrorMessage(outcome.error ?? "Source request failed."),
          },
        });
    }
  } catch (error) {
    logger.warn({ err: error, sourceKey: definition.key }, "Source health could not be recorded");
  }
}
