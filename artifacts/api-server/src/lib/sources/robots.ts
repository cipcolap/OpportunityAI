import { fetchReadablePage, safeHttpUrl, SourcePageError } from "../research-source.ts";
import { SourceAdapterError } from "./types.ts";

export const SOURCE_ROBOTS_USER_AGENT = "OpportunityAI research bot";
const MAX_ROBOTS_BYTES = 100_000;

type RobotsRule = { allow: boolean; pattern: string };

function robotRuleRegex(pattern: string): RegExp {
  let source = "^";
  for (const character of pattern) {
    if (character === "*") source += ".*";
    else if (character === "$") source += "$";
    else source += character.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  }
  if (!pattern.endsWith("$")) source += ".*";
  return new RegExp(source);
}

export function robotsAllows(
  robotsText: string,
  path: string,
  userAgent = SOURCE_ROBOTS_USER_AGENT,
): boolean {
  const groups: Array<{ agents: string[]; rules: RobotsRule[] }> = [];
  let current: { agents: string[]; rules: RobotsRule[] } | null = null;
  let sawRule = false;
  for (const rawLine of robotsText.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    const directive = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (directive === "user-agent") {
      if (!current || sawRule) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      sawRule = false;
    } else if ((directive === "allow" || directive === "disallow") && current) {
      current.rules.push({ allow: directive === "allow", pattern: value });
      sawRule = true;
    }
  }

  const agent = userAgent.toLowerCase();
  const matchesAgent = (candidate: string) => candidate === agent
    || (agent.startsWith(candidate) && /[\s/]/.test(agent.slice(candidate.length, candidate.length + 1)));
  const matching = groups.filter((group) => group.agents.some((candidate) => candidate === "*" || matchesAgent(candidate)));
  const specific = matching.filter((group) => group.agents.some((candidate) => candidate !== "*" && matchesAgent(candidate)));
  const rules = (specific.length ? specific : matching)
    .flatMap((group) => group.rules)
    .map((rule) => ({ ...rule, specificity: rule.pattern.length }))
    .filter((rule) => rule.pattern && robotRuleRegex(rule.pattern).test(path))
    .sort((left, right) => right.specificity - left.specificity);
  if (!rules.length) return true;
  const mostSpecific = rules[0]!;
  return rules
    .filter((rule) => rule.specificity === mostSpecific.specificity)
    .some((rule) => rule.allow);
}

export type RobotsFetcher = (url: string) => Promise<{ text: string; finalUrl: string }>;

export async function fetchRobotsTxt(
  url: string,
  options: { fetchPage?: typeof fetchReadablePage; timeoutMs?: number } = {},
): Promise<{ text: string; finalUrl: string }> {
  const target = safeHttpUrl(url);
  const robotsUrl = new URL("/robots.txt", target.origin).toString();
  try {
    const page = await (options.fetchPage ?? fetchReadablePage)(robotsUrl, {
      maxBytes: MAX_ROBOTS_BYTES,
      timeoutMs: options.timeoutMs,
      minTextLength: 0,
      allowedContentTypes: ["text/plain"],
    });
    if (new URL(page.finalUrl).origin !== target.origin) {
      throw new SourcePageError("The robots.txt redirect left the source origin.", 302);
    }
    return { text: page.textContent, finalUrl: page.finalUrl };
  } catch (error) {
    if (error instanceof SourcePageError && (error.status === 404 || error.status === 410)) {
      return { text: "", finalUrl: robotsUrl };
    }
    throw error;
  }
}

export async function assertSourceRobotsAllowed(
  url: string,
  fetchRobots: RobotsFetcher = fetchRobotsTxt,
): Promise<void> {
  const target = safeHttpUrl(url);
  const robotsUrl = new URL("/robots.txt", target.origin).toString();
  const robots = await fetchRobots(robotsUrl);
  if (new URL(robots.finalUrl).origin !== target.origin) {
    throw new SourceAdapterError("blocked", "The robots.txt redirect left the source origin.");
  }
  if (!robotsAllows(robots.text, `${target.pathname}${target.search}`)) {
    throw new SourceAdapterError("terms_restricted", `Robots rules do not permit ${target.pathname}.`);
  }
}
