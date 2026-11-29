import { canonicalizeSourceUrl } from "../research-source.ts";
import type { SourceCandidate } from "./types.ts";

export type RetrievalMethod =
  | "directory_link"
  | "official_api"
  | "official_rss"
  | "approved_page"
  | "web_search";

export type NormalizedCandidate = {
  title: string;
  snippet: string;
  url: string;
  canonicalUrl: string;
  domain: string;
  type: string;
  sourceKey: string;
  rawMetadata: Record<string, unknown>;
  query?: string;
  rank?: number;
};

export function candidateRetrievalMethod(
  rawMetadata: Record<string, unknown>,
): RetrievalMethod {
  if (rawMetadata.discoveredFromDirectory === true) return "directory_link";
  switch (rawMetadata.retrievalMethod) {
    case "official_api":
    case "official_rss":
    case "approved_page":
      return rawMetadata.retrievalMethod;
    default:
      return "web_search";
  }
}

/**
 * Only explicit keywords are used. Anything unclear stays "other" rather than
 * guessing a category the source did not state.
 */
export function inferOpportunityType(text: string): string {
  const lower = text.toLowerCase();
  if (lower.includes("scholarship")) return "scholarship";
  if (lower.includes("hackathon")) return "hackathon";
  if (lower.includes("summer school") || lower.includes("summer programme") || lower.includes("summer program")) return "summer_school";
  if (lower.includes("internship")) return "internship";
  if (lower.includes("research program") || lower.includes("research programme")) return "research_program";
  if (lower.includes("fellowship")) return "fellowship";
  if (lower.includes("olympiad")) return "olympiad";
  if (lower.includes("grant")) return "grant";
  if (lower.includes("competition")) return "competition";
  return "other";
}

export function normalizeCandidate(candidate: SourceCandidate): NormalizedCandidate | null {
  const title = candidate.title.replace(/\s+/g, " ").trim();
  if (!title) return null;
  let canonicalUrl: string;
  let url: URL;
  try {
    canonicalUrl = canonicalizeSourceUrl(candidate.url);
    url = new URL(candidate.url);
  } catch {
    return null;
  }
  return {
    title: title.slice(0, 500),
    snippet: candidate.snippet.replace(/\s+/g, " ").trim().slice(0, 2_000),
    url: url.toString(),
    canonicalUrl,
    domain: url.hostname,
    type: candidate.sourceKey === "ted" ? "procurement" : inferOpportunityType(`${title} ${candidate.snippet}`),
    sourceKey: candidate.sourceKey,
    rawMetadata: candidate.rawMetadata,
    ...(candidate.query ? { query: candidate.query } : {}),
    ...(candidate.rank != null ? { rank: candidate.rank } : {}),
  };
}
