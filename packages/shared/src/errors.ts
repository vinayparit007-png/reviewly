/**
 * Typed errors let the worker decide what to do without string-matching messages:
 * - retryable errors go back to BullMQ for exponential backoff;
 * - non-retryable ones (stale job, bad input, budget) finish the job immediately.
 */
export class ReviewlyError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** A newer push superseded this job. Never post its results. */
export class StaleJobError extends ReviewlyError {
  constructor(message = "job superseded by a newer head commit") {
    super(message, false);
  }
}

export class TimeoutError extends ReviewlyError {
  constructor(label: string, ms: number) {
    super(`${label} timed out after ${ms}ms`, true);
  }
}

export class BudgetExceededError extends ReviewlyError {
  constructor(message: string) {
    super(message, false);
  }
}

export class SchemaValidationError extends ReviewlyError {
  constructor(
    message: string,
    readonly issues: unknown,
  ) {
    super(message, false);
  }
}

/** A tool call the model made was invalid (bad path, escaped workspace...). Reported back to the model. */
export class ToolError extends ReviewlyError {}

export class ConfigError extends ReviewlyError {}

export function isRetryable(err: unknown): boolean {
  if (err instanceof ReviewlyError) return err.retryable;
  // Unknown errors (network resets, 5xx) are retried; the attempt cap bounds the damage.
  return true;
}
