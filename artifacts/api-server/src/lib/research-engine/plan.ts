import type { UserProfile } from "@workspace/db";

const PLANNING_TIMEOUT_MS = 8_000;

export type ResearchPlanInput = {
  goal: string;
  types?: string[];
  countries?: string[];
};

export function buildDeterministicQuery(input: ResearchPlanInput, country?: string | null): string {
  return [input.goal, ...(input.types ?? []), ...(input.countries ?? []), country ?? ""]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 400);
}

async function planQueriesWithLlm(
  input: ResearchPlanInput,
  profile: Pick<UserProfile, "age" | "country" | "educationLevel" | "fields" | "languages" | "goals" | "preferredTypes"> | null,
): Promise<string[]> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("AI provider is not configured.");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PLANNING_TIMEOUT_MS);
  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: process.env.OPENAI_MODEL || "gpt-5-mini",
        max_completion_tokens: 600,
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "You plan web searches for an opportunity research agent. Return JSON only with a queries array of 2 to 4 concise search queries. Never invent opportunities or facts. Use the profile only to make discovery queries.",
          },
          {
            role: "user",
            content: JSON.stringify({
              goal: input.goal,
              requestedTypes: input.types ?? [],
              requestedCountries: input.countries ?? [],
              profile: profile
                ? {
                    age: profile.age,
                    country: profile.country,
                    educationLevel: profile.educationLevel,
                    fields: profile.fields,
                    languages: profile.languages,
                    goals: profile.goals,
                    preferredTypes: profile.preferredTypes,
                  }
                : null,
            }),
          },
        ],
      }),
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) throw new Error(`AI provider returned ${response.status}.`);
    const payload = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = payload.choices?.[0]?.message?.content;
    if (!content) throw new Error("AI provider returned no search plan.");
    const parsed = JSON.parse(content) as { queries?: unknown };
    const queries = Array.isArray(parsed.queries)
      ? parsed.queries
          .filter((query): query is string => typeof query === "string" && query.trim().length > 0)
          .map((query) => query.trim().slice(0, 300))
          .slice(0, 4)
      : [];
    if (!queries.length) throw new Error("AI provider returned an empty search plan.");
    return queries;
  } finally {
    clearTimeout(timeout);
  }
}

export async function planQueries(
  input: ResearchPlanInput,
  profile: Pick<UserProfile, "age" | "country" | "educationLevel" | "fields" | "languages" | "goals" | "preferredTypes"> | null,
): Promise<{ queries: string[]; source: "llm" | "deterministic"; note: string | null }> {
  const fallback = buildDeterministicQuery(input, profile?.country);
  try {
    const queries = await planQueriesWithLlm(input, profile);
    return { queries, source: "llm", note: null };
  } catch (error) {
    return {
      queries: [fallback],
      source: "deterministic",
      note: error instanceof Error ? error.message : "AI planning was unavailable.",
    };
  }
}
