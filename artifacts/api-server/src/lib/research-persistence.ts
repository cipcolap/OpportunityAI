import { JobLeaseLostError, RunNotWritableError } from "./research-engine/errors.ts";

export class SourcePersistenceError extends Error {
  constructor() {
    super("Retrieved source content could not be persisted.");
    this.name = "SourcePersistenceError";
  }
}

export async function persistSourceBundle<Result>(persist: () => Promise<Result>): Promise<Result> {
  try {
    return await persist();
  } catch (error) {
    if (error instanceof RunNotWritableError || error instanceof JobLeaseLostError) throw error;
    throw new SourcePersistenceError();
  }
}
