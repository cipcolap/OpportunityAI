import type { Opportunity, UserProfile } from "@workspace/db";

export type EligibilityStatus =
  | "eligible"
  | "potentially_eligible"
  | "not_eligible"
  | "insufficient_information";

export type EligibilityMatch = {
  eligibility: EligibilityStatus;
  score: null;
  scoreStatus: EligibilityStatus;
  matchedFactors: string[];
  mismatchedFactors: string[];
  unknownFactors: string[];
  blockers: string[];
  explanations: string[];
  evidenceIds: string[];
};

type CriterionState = "matched" | "mismatched" | "unknown";
type Criterion =
  | "Age"
  | "Country"
  | "Field"
  | "Goal type"
  | "Language"
  | "Education"
  | "Enrollment"
  | "Grade level"
  | "Academic requirements"
  | "Previous experience";

type EligibilityModel = Partial<NonNullable<Opportunity["eligibilityModel"]>>;

const CRITERIA: readonly Criterion[] = [
  "Age",
  "Country",
  "Field",
  "Goal type",
  "Language",
  "Education",
  "Enrollment",
  "Grade level",
  "Academic requirements",
  "Previous experience",
];
const HARD_CRITERIA = new Set<Criterion>(["Age", "Country", "Education", "Enrollment"]);

function normalized(value: string): string {
  return value.trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

function values(value: string[] | null | undefined): string[] {
  return [...new Set((value ?? []).map(normalized).filter(Boolean))];
}

function overlaps(left: string[], right: string[]): boolean {
  const rightValues = new Set(right.map(normalized));
  return left.some((item) => rightValues.has(normalized(item)));
}

function global(values: string[]): boolean {
  return values.some((item) => /^(?:global|worldwide|any country|all countries)$/.test(normalized(item)));
}

function countryMatches(allowed: string[], candidates: string[]): boolean {
  if (global(allowed)) return true;
  const aliases: Record<string, string> = {
    kz: "kazakhstan",
    "kazakhstan republic": "kazakhstan",
    ru: "russia",
    "russian federation": "russia",
    us: "united states",
    usa: "united states",
    "u s a": "united states",
    uk: "united kingdom",
    "great britain": "united kingdom",
  };
  const normalizeCountry = (value: string) => {
    const item = normalized(value);
    return aliases[item] ?? item;
  };
  const candidateValues = new Set(candidates.map(normalizeCountry));
  return allowed.some((item) => candidateValues.has(normalizeCountry(item)));
}

function profileAge(profile: UserProfile, now: Date): number | null {
  if (profile.age != null && Number.isInteger(profile.age)) return profile.age;
  if (!profile.dateOfBirth) return null;
  const birth = new Date(`${profile.dateOfBirth}T00:00:00.000Z`);
  if (Number.isNaN(birth.getTime())) return null;
  let age = now.getUTCFullYear() - birth.getUTCFullYear();
  const monthDifference = now.getUTCMonth() - birth.getUTCMonth();
  if (monthDifference < 0 || (monthDifference === 0 && now.getUTCDate() < birth.getUTCDate())) age -= 1;
  return age >= 0 && age <= 130 ? age : null;
}

function educationGroup(value: string): "school" | "undergraduate" | "graduate" | "other" | null {
  const item = normalized(value);
  if (!item) return null;
  if (["high school", "secondary school", "school", "highschool", "secondary education"].includes(item)) return "school";
  if (["undergraduate", "bachelor", "bachelors", "university student", "undergraduate student"].includes(item)) return "undergraduate";
  if (["graduate", "master", "masters", "postgraduate", "phd", "doctoral", "doctorate"].includes(item)) return "graduate";
  return "other";
}

function educationListMatches(allowed: string[], profileLevel: string): boolean {
  const group = educationGroup(profileLevel);
  if (!group) return false;
  return allowed.some((item) => {
    const candidate = normalized(item);
    if (candidate === normalized(profileLevel)) return true;
    if (["university", "college", "higher education"].includes(candidate)) {
      return group === "undergraduate" || group === "graduate";
    }
    if (["postgraduate", "graduate degree"].includes(candidate)) return group === "graduate";
    return educationGroup(candidate) === group;
  });
}

export function calculateEligibility(
  profile: UserProfile | null,
  opportunity: Opportunity,
  now: Date = new Date(),
): EligibilityMatch {
  const model: EligibilityModel = opportunity.eligibilityModel ?? {};
  const states = new Map<Criterion, CriterionState>();
  const blockers: string[] = [];
  const explanations: string[] = [];
  const set = (criterion: Criterion, state: CriterionState, explanation: string) => {
    states.set(criterion, state);
    explanations.push(explanation);
  };
  const block = (message: string) => blockers.push(message);

  const age = profile ? profileAge(profile, now) : null;
  const ageMin = model.ageMin ?? opportunity.ageMin;
  const ageMax = model.ageMax ?? opportunity.ageMax;
  if (age == null || (ageMin == null && ageMax == null) || (ageMin != null && ageMax != null && ageMin > ageMax)) {
    set("Age", "unknown", "Age eligibility cannot be determined from the stated requirements and profile.");
  } else if ((ageMin != null && age < ageMin) || (ageMax != null && age > ageMax)) {
    set("Age", "mismatched", `The stated age range is ${ageMin ?? "any minimum"}–${ageMax ?? "any maximum"}.`);
    block("The stated age range does not include the profile age.");
  } else {
    set("Age", "matched", `The profile age is within the stated ${ageMin != null && ageMax != null ? "range" : "limit"}.`);
  }

  const citizenship = values(model.citizenship);
  const residence = values(model.residenceCountries);
  const legacyCountries = values(opportunity.countries);
  const geographicChecks: Array<{ state: CriterionState; label: string }> = [];
  if (citizenship.length) {
    if (!profile?.citizenship) geographicChecks.push({ state: "unknown", label: "citizenship" });
    else if (countryMatches(citizenship, [profile.citizenship])) geographicChecks.push({ state: "matched", label: "citizenship" });
    else {
      geographicChecks.push({ state: "mismatched", label: "citizenship" });
      block("The stated citizenship requirement does not include the profile citizenship.");
    }
  }
  if (residence.length) {
    if (!profile?.country) geographicChecks.push({ state: "unknown", label: "country of residence" });
    else if (countryMatches(residence, [profile.country])) geographicChecks.push({ state: "matched", label: "country of residence" });
    else {
      geographicChecks.push({ state: "mismatched", label: "country of residence" });
      block("The stated country-of-residence requirement does not include the profile country.");
    }
  }
  if (!geographicChecks.length && legacyCountries.length) {
    const candidates = [profile?.citizenship, profile?.country].filter((item): item is string => Boolean(item));
    if (candidates.length && countryMatches(legacyCountries, candidates)) {
      geographicChecks.push({ state: "matched", label: "listed country" });
    } else {
      geographicChecks.push({
        state: "unknown",
        label: "listed country",
      });
      explanations.push("The listed countries do not establish whether citizenship or residence is required.");
    }
  }
  const geographicState = geographicChecks.some((item) => item.state === "mismatched")
    ? "mismatched"
    : geographicChecks.some((item) => item.state === "unknown")
      ? "unknown"
      : geographicChecks.some((item) => item.state === "matched")
        ? "matched"
        : "unknown";
  set("Country", geographicState, geographicChecks.length
    ? `Geographic eligibility was checked against ${geographicChecks.map((item) => item.label).join(" and ")}.`
    : "No geographic eligibility requirement is stated.");

  const opportunityFields = values(opportunity.fields);
  const profileFields = values(profile?.fields);
  if (!opportunityFields.length || !profileFields.length) {
    set("Field", "unknown", "Field alignment cannot be determined from the stated requirements and profile.");
  } else if (overlaps(opportunityFields, profileFields)) {
    set("Field", "matched", "The profile fields overlap with the opportunity fields.");
  } else {
    set("Field", "mismatched", "No direct overlap was found between the profile and opportunity fields.");
  }

  const preferredTypes = values(profile?.preferredTypes);
  if (!preferredTypes.length) {
    set("Goal type", "unknown", "No preferred opportunity types are recorded in the profile.");
  } else if (preferredTypes.includes(normalized(opportunity.type))) {
    set("Goal type", "matched", "The opportunity type matches a profile preference.");
  } else {
    set("Goal type", "mismatched", "The opportunity type does not match a recorded profile preference.");
  }

  const requiredLanguages = values(model.languages ?? opportunity.languages);
  const profileLanguages = values([
    ...(profile?.languages ?? []),
    ...(profile?.languageProficiency ?? []).map((item) => item.language),
  ]);
  if (!requiredLanguages.length || !profileLanguages.length) {
    set("Language", "unknown", "Language eligibility cannot be determined from the stated requirements and profile.");
  } else if (overlaps(requiredLanguages, profileLanguages)) {
    set("Language", "matched", "At least one stated program language matches the profile.");
  } else {
    set("Language", "unknown", "The profile does not list a stated program language; this is not treated as proof of ineligibility.");
  }

  const educationLevels = values(model.educationLevels);
  const profileEducation = profile?.educationLevel?.trim() ?? "";
  if (!educationLevels.length || !profileEducation) {
    set("Education", "unknown", "Education eligibility cannot be determined from the stated requirements and profile.");
  } else if (educationListMatches(educationLevels, profileEducation)) {
    set("Education", "matched", "The profile education level matches the stated requirement.");
  } else {
    set("Education", "mismatched", "The profile education level is outside the stated education levels.");
    block("The stated education levels do not include the profile education level.");
  }

  if (model.enrollmentRequired == null) {
    set("Enrollment", "unknown", "The source does not establish whether current enrollment is required.");
  } else if (!model.enrollmentRequired) {
    set("Enrollment", "matched", "The source states that current enrollment is not required.");
  } else if (!profileEducation) {
    set("Enrollment", "unknown", "Current enrollment cannot be checked because the profile education level is missing.");
  } else if (educationGroup(profileEducation) === "school") {
    set("Enrollment", "mismatched", "The opportunity requires current university enrollment, but the profile records secondary school.");
    block("Current university enrollment is required and the profile records secondary school.");
  } else if (educationGroup(profileEducation) === "other") {
    set("Enrollment", "unknown", "The profile education level does not establish current university enrollment.");
  } else {
    set("Enrollment", "matched", "The profile records university-level education.");
  }

  const gradeLevels = values(model.gradeLevels);
  if (!gradeLevels.length) {
    set("Grade level", "unknown", "No grade-level restriction is stated.");
  } else if (!profileEducation) {
    set("Grade level", "unknown", "Grade-level eligibility cannot be checked because the profile education level is missing.");
  } else if (educationGroup(profileEducation) !== "school") {
    set("Grade level", "mismatched", "The opportunity states school grade levels, but the profile records university-level education.");
    block("The stated school grade levels do not include the profile education level.");
  } else {
    set("Grade level", "unknown", "The profile does not record a specific school grade.");
  }

  const academicRequirements = values(model.academicRequirements);
  set("Academic requirements", "unknown",
    academicRequirements.length ? "Academic requirements are stated but cannot be evaluated automatically." : "No additional academic requirement is stated.");
  const previousExperience = values(model.previousExperience);
  set("Previous experience", "unknown",
    previousExperience.length ? "Previous-experience requirements are stated but cannot be evaluated automatically." : "No previous-experience requirement is stated.");

  const matchedFactors = CRITERIA.filter((criterion) => states.get(criterion) === "matched");
  const mismatchedFactors = CRITERIA.filter((criterion) => states.get(criterion) === "mismatched");
  const unknownFactors = CRITERIA.filter((criterion) => states.get(criterion) === "unknown");
  const hasMatchedHardCriterion = CRITERIA.some((criterion) => HARD_CRITERIA.has(criterion) && states.get(criterion) === "matched");
  const eligibility: EligibilityStatus = blockers.length
    ? "not_eligible"
    : !hasMatchedHardCriterion
      ? "insufficient_information"
      : CRITERIA.some((criterion) => HARD_CRITERIA.has(criterion) && states.get(criterion) === "unknown")
        || (gradeLevels.length > 0 && states.get("Grade level") === "unknown")
        ? "potentially_eligible"
        : "eligible";

  return {
    eligibility,
    score: null,
    scoreStatus: eligibility,
    matchedFactors,
    mismatchedFactors,
    unknownFactors,
    blockers,
    explanations,
    evidenceIds: [...new Set((model.evidenceIds ?? []).filter((id): id is string => typeof id === "string" && id.length > 0))],
  };
}
