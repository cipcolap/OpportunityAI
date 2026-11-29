export class JobLeaseLostError extends Error {
  constructor(message = "The worker no longer owns this job lease.") {
    super(message);
    this.name = "JobLeaseLostError";
  }
}

export class RunNotWritableError extends Error {
  constructor(message = "The research run is no longer writable.") {
    super(message);
    this.name = "RunNotWritableError";
  }
}

export class WorkerShutdownError extends Error {
  constructor(message = "The research worker is shutting down.") {
    super(message);
    this.name = "WorkerShutdownError";
  }
}
