import {
  LEASE_MS,
  nextProcessingStep,
  retryTime,
} from "../../apps/web/utils/imap/processing-policy.ts";

// One message, two runs. Time advances only through expire(). An attempt is
// stored as three plain values, with number 0 when there is none.
let now = 0;
let processedAt: number | null = null;
let number = 0;
let claimedAt = 0;
let until = 0;
let successes = 0;
// What each run plans to claim (-2: nothing, -1: an unclaimed message, or the
// claim it takes over), and which claim it works on (0: none).
let planA = -2;
let planB = -2;
let claimA = 0;
let claimB = 0;

export function planByA() {
  if (claimA === 0) planA = plan();
}
export function planByB() {
  if (claimB === 0) planB = plan();
}
export function claimByA() {
  if (planA === -2) return;
  claimA = claim(planA);
  planA = -2;
}
export function claimByB() {
  if (planB === -2) return;
  claimB = claim(planB);
  planB = -2;
}
export function succeedA() {
  succeed(claimA);
  claimA = 0;
}
export function succeedB() {
  succeed(claimB);
  claimB = 0;
}
export function failA() {
  fail(claimA);
  claimA = 0;
}
export function failB() {
  fail(claimB);
  claimB = 0;
}
export function crashA() {
  claimA = 0;
}
export function crashB() {
  claimB = 0;
}
// Assumes a live run settles its message before the lease ends.
export function expire() {
  if (claimA === 0 && claimB === 0 && number > 0 && now < until) now = until;
}

export function processOnce() {
  return successes <= 1 && !(claimA > 0 && claimB > 0);
}
export function boundedAttempts() {
  return number <= 6;
}
/** Until it succeeds or runs out of tries, something leads back to it. */
export function neverLost() {
  if (successes > 0 || number === 6) return true;
  return processedAt === null || (number > 0 && processedAt === claimedAt);
}

function plan() {
  if (number === 0) return processedAt === null ? -1 : -2;
  const step = nextProcessingStep({
    attempt: { number, claimedAt, until },
    processedAt,
    now,
  });
  return step.action === "claim" ? (step.expected ?? -1) : -2;
}
function claim(expected: number) {
  if ((processedAt ?? -1) !== expected) return 0;
  now += 1;
  processedAt = now;
  number += 1;
  claimedAt = now;
  until = now + LEASE_MS;
  return now;
}
function succeed(claimed: number) {
  if (claimed === 0) return;
  successes += 1;
  if (claimed === claimedAt) number = 0;
}
function fail(claimed: number) {
  if (claimed === 0 || claimed !== claimedAt) return;
  const retry = retryTime(number, now);
  if (retry === null) return;
  until = retry;
  processedAt = null;
}
