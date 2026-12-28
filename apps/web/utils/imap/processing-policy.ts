// Kept free of imports: scripts/mail-models checks these decisions exhaustively.

const MINUTE_MS = 60_000;
/** Longer than one message ever takes, so an expired lease means a crash. */
export const LEASE_MS = 15 * MINUTE_MS;
// Rules skip mail older than a day, so later retries would do nothing.
const RETRY_DELAYS_MS = [1, 5, 30, 120, 360].map(
  (minutes) => minutes * MINUTE_MS,
);

/**
 * The latest try at one message. `until` is when the next try may start: the
 * end of the lease while this one runs, the retry time once it has failed.
 */
export type ProcessingAttempt = {
  number: number;
  claimedAt: number;
  until: number;
};

type ProcessingStep =
  /** Take the message, provided its processedAt still equals `expected`. */
  | { action: "claim"; expected: number | null; number: number }
  | { action: "give_up"; expected: number | null }
  | { action: "wait" }
  /** Another run or path settled the message: drop the attempt. */
  | { action: "forget" };

/** What to do with a message that was tried before. */
export function nextProcessingStep({
  attempt,
  processedAt,
  now,
}: {
  attempt: ProcessingAttempt;
  processedAt: number | null;
  now: number;
}): ProcessingStep {
  if (now < attempt.until) return { action: "wait" };
  // Still holding its own claim means the process died before settling it.
  if (processedAt !== null && processedAt !== attempt.claimedAt) {
    return { action: "forget" };
  }
  if (attempt.number > RETRY_DELAYS_MS.length) {
    return { action: "give_up", expected: processedAt };
  }
  return {
    action: "claim",
    expected: processedAt,
    number: attempt.number + 1,
  };
}

/** When to try again after a failure, or null once every retry is used. */
export function retryTime(attemptNumber: number, now: number): number | null {
  const delay = RETRY_DELAYS_MS[attemptNumber - 1];
  return delay === undefined ? null : now + delay;
}
