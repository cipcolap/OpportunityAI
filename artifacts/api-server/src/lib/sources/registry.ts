import { EC_SOURCE, EcAdapter } from "./ec.ts";
import { JASA_SOURCE, JasaAdapter } from "./jasa.ts";
import { NSF_SOURCE, NsfAdapter } from "./nsf.ts";
import { OFFICIAL_PAGE_SOURCE, OfficialPageAdapter } from "./official-page.ts";
import { SSP_SOURCE, SspAdapter } from "./ssp.ts";
import { TAVILY_SOURCE, TavilyAdapter } from "./tavily.ts";
import { TED_SOURCE, TedAdapter } from "./ted.ts";
import type { SourceAdapter, SourceDefinition } from "./types.ts";

export const SOURCE_DEFINITIONS: readonly SourceDefinition[] = [
  TAVILY_SOURCE,
  JASA_SOURCE,
  OFFICIAL_PAGE_SOURCE,
  TED_SOURCE,
  EC_SOURCE,
  NSF_SOURCE,
  SSP_SOURCE,
];

export function getSourceDefinition(key: string): SourceDefinition | undefined {
  return SOURCE_DEFINITIONS.find((definition) => definition.key === key);
}

export function isIngestionAllowed(
  definition: SourceDefinition,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!definition.enabled || definition.termsStatus !== "allowed") return false;
  if (definition.key === JASA_SOURCE.key) return env.JASA_INGESTION_APPROVED?.trim().toLowerCase() === "true";
  return true;
}

export function createAdapter(
  definition: SourceDefinition,
  env: NodeJS.ProcessEnv = process.env,
): SourceAdapter {
  switch (definition.adapterKey) {
    case "tavily":
      return new TavilyAdapter({ env });
    case "jasa":
      return new JasaAdapter({ env });
    case "official_page":
      return new OfficialPageAdapter({ env });
    case "ted":
      return new TedAdapter();
    case "ec":
      return new EcAdapter();
    case "nsf":
      return new NsfAdapter();
    case "ssp":
      return new SspAdapter();
    default:
      throw new Error(`No adapter is registered for ${definition.adapterKey}.`);
  }
}

export function createSearchAdapters(
  options: { env?: NodeJS.ProcessEnv; definitions?: readonly SourceDefinition[] } = {},
): SourceAdapter[] {
  const env = options.env ?? process.env;
  return (options.definitions ?? SOURCE_DEFINITIONS)
    .filter((definition) => definition.capabilities.search)
    .filter((definition) => isIngestionAllowed(definition, env))
    .map((definition) => createAdapter(definition, env));
}

export function sourceContentTermsStatus(definition: SourceDefinition): string | null {
  return definition.contentTermsStatus ?? null;
}

export function createIngestionAdapters(
  options: { env?: NodeJS.ProcessEnv; definitions?: readonly SourceDefinition[] } = {},
): SourceAdapter[] {
  const env = options.env ?? process.env;
  return (options.definitions ?? SOURCE_DEFINITIONS)
    .filter((definition) => definition.capabilities.search || definition.capabilities.fetch)
    .filter((definition) => isIngestionAllowed(definition, env))
    .map((definition) => createAdapter(definition, env))
    .filter((adapter) => adapter.getCapabilities().search || typeof adapter.discover === "function");
}

export function createOfficialPageAdapter(): OfficialPageAdapter {
  return new OfficialPageAdapter();
}
