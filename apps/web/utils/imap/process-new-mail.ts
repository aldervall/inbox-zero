import type { Prisma } from "@/generated/prisma/client";
import { createEmailProvider } from "@/utils/email/provider";
import type { EmailProvider } from "@/utils/email/types";
import {
  captureException,
  isInvalidGrantError,
  isOutlookItemNotFoundError,
} from "@/utils/error";
import {
  LEASE_MS,
  nextProcessingStep,
  type ProcessingAttempt,
  retryTime,
} from "@/utils/imap/processing-policy";
import { applySenderFilters } from "@/utils/imap/sender-filters";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { redis } from "@/utils/redis";
import { withMessageProcessingLock } from "@/utils/redis/message-processing";
import { hasBlockingSenders } from "@/utils/senders/filters";
import {
  blockIfUnsubscribed,
  processHistoryItem,
} from "@/utils/webhook/process-history-item";
import {
  getWebhookEmailAccount,
  type ValidatedWebhookAccount,
  validateWebhookAccount,
} from "@/utils/webhook/validate-webhook-account";

const ATTEMPTS_TTL_SECONDS = 7 * 24 * 60 * 60;

type Claim = { messageId: string; attempt: ProcessingAttempt };

const running = new Map<string, Promise<void>>();

/**
 * Settles mail that is not for automation, then reports whether any other mail
 * still waits for it, including mail waiting for a retry.
 */
export async function hasNewImapMail(mailboxId: string): Promise<boolean> {
  const waiting = await waitingForAutomation(mailboxId);
  if (!waiting) return false;
  await prisma.imapMessage.updateMany({
    where: {
      mailboxId,
      processedAt: null,
      deletedAt: null,
      OR: [
        // Present at the first sync, or saved before it finished.
        { createdAt: { lte: waiting.initializedAt } },
        // Drafts stay open: sending one can turn it into the sent message.
        { folder: { role: null } },
        { folder: { role: { notIn: ["INBOX", "SENT", "DRAFT"] } } },
      ],
    },
    data: { processedAt: new Date() },
  });
  const [message, attempts] = await Promise.all([
    prisma.imapMessage.findFirst({
      where: waiting.where,
      select: { id: true },
    }),
    redis.hlen(attemptsKey(mailboxId)),
  ]);
  return Boolean(message) || attempts > 0;
}

/**
 * Runs new inbox and sent mail through the user's automation, one message at a
 * time. Must run inside a request, because the automation uses `after()`.
 *
 * Setting processedAt claims a message, so concurrent runs never share one.
 * The attempt is also kept in Redis, which brings back a message whose run
 * failed or died: it is retried five times over about nine hours, then logged
 * as an error and left alone. Rules that already ran are not run again.
 */
export function processNewImapMail(input: {
  emailAccountId: string;
  logger: Logger;
}): Promise<void> {
  const existing = running.get(input.emailAccountId);
  if (existing) return existing;
  const run = processAll(input).finally(() =>
    running.delete(input.emailAccountId),
  );
  running.set(input.emailAccountId, run);
  return run;
}

async function processAll({
  emailAccountId,
  logger,
}: {
  emailAccountId: string;
  logger: Logger;
}) {
  if (!(await hasNewImapMail(emailAccountId))) return;

  const { email } = await prisma.emailAccount.findUniqueOrThrow({
    where: { id: emailAccountId },
    select: { email: true },
  });
  const account = await getWebhookEmailAccount({ email }, logger);
  const validation = await validateWebhookAccount(account, logger);
  // A disconnected mailbox catches up once the user signs in again.
  if (
    !account?.account?.refresh_token ||
    !account.account.access_token ||
    account.account.disconnectedAt
  ) {
    return;
  }

  const provider = await createEmailProvider({
    emailAccountId,
    provider: "imap",
    logger,
  });
  // Senders the user blocked or auto-archives need no rules and no AI. Without
  // either the mail is done, so that enabling a rule later leaves it alone.
  if (
    !validation.success &&
    !(await hasBlockingSenders({ emailAccountId, provider }))
  ) {
    await settleWithoutAutomation(emailAccountId);
    return;
  }

  for (;;) {
    const claim = await claimNext(emailAccountId, logger);
    if (!claim) return;
    const messageLogger = logger.with({ messageId: claim.messageId });
    try {
      await processMessage({
        messageId: claim.messageId,
        emailAccountId,
        automation: validation.success ? validation.data : null,
        provider,
        logger: messageLogger,
      });
    } catch (error) {
      await settleFailure(emailAccountId, claim, error, messageLogger);
      if (isInvalidGrantError(error)) return;
      continue;
    }
    await forgetAttempt(emailAccountId, claim);
  }
}

async function processMessage({
  messageId,
  emailAccountId,
  automation,
  provider,
  logger,
}: {
  messageId: string;
  emailAccountId: string;
  /** Null when the user has no rules or no AI access. */
  automation: ValidatedWebhookAccount | null;
  provider: EmailProvider;
  logger: Logger;
}) {
  // Comes from our own index, so filtered mail is never downloaded.
  const indexed = await findMessage(provider, messageId, "metadata");
  if (indexed?.labelIds?.includes("INBOX")) {
    const archived = await applySenderFilters({
      provider,
      message: indexed,
      logger,
    });
    if (archived) return;
    if (!automation) {
      await blockIfUnsubscribed({
        provider,
        message: indexed,
        emailAccountId,
        logger,
      });
    }
  }
  if (!automation) return;

  const message = await findMessage(provider, messageId, "full");
  const isInScope = message?.labelIds?.some(
    (label) => label === "INBOX" || label === "SENT",
  );
  if (!message || !isInScope) {
    logger.info("Skipping message no longer in inbox or sent items");
    return;
  }

  const { emailAccount, hasAutomationRules, hasAiAccess } = automation;
  const { skipped } = await withMessageProcessingLock(
    { userEmail: emailAccount.email, messageId },
    () =>
      processHistoryItem(
        { messageId, threadId: message.threadId, message },
        {
          provider,
          isNewMessage: true,
          rules: emailAccount.rules,
          hasAutomationRules,
          hasAiAccess,
          emailAccount: { ...emailAccount, account: { provider: "imap" } },
          logger,
        },
      ),
  );
  // The other holder might still fail, so look again later.
  if (skipped) throw new Error("Message is already being processed");
}

async function findMessage(
  provider: EmailProvider,
  messageId: string,
  format: "full" | "metadata",
) {
  try {
    return await provider.getMessage(messageId, { format });
  } catch (error) {
    if (isOutlookItemNotFoundError(error)) return null;
    throw error;
  }
}

async function claimNext(
  mailboxId: string,
  logger: Logger,
): Promise<Claim | null> {
  const attempts =
    (await redis.hgetall<Record<string, ProcessingAttempt>>(
      attemptsKey(mailboxId),
    )) ?? {};

  for (const [messageId, attempt] of Object.entries(attempts)) {
    if (Date.now() < attempt.until) continue;
    const row = await prisma.imapMessage.findFirst({
      where: { id: messageId, mailboxId, deletedAt: null },
      select: { processedAt: true },
    });
    if (!row) {
      await redis.hdel(attemptsKey(mailboxId), messageId);
      continue;
    }
    const step = nextProcessingStep({
      attempt,
      processedAt: toTime(row.processedAt),
      now: Date.now(),
    });
    if (step.action === "claim") {
      const claim = await claimMessage(mailboxId, messageId, step);
      if (claim) return claim;
    } else if (step.action === "give_up") {
      await setProcessedAt(messageId, step.expected, new Date());
      await redis.hdel(attemptsKey(mailboxId), messageId);
      reportGivenUp(new Error("Processing was interrupted"), messageId, logger);
    } else if (step.action === "forget") {
      await redis.hdel(attemptsKey(mailboxId), messageId);
    }
  }

  const waiting = await waitingForAutomation(mailboxId);
  if (!waiting) return null;
  for (;;) {
    const message = await prisma.imapMessage.findFirst({
      where: { AND: [waiting.where, { id: { notIn: Object.keys(attempts) } }] },
      orderBy: { internalDate: "asc" },
      select: { id: true },
    });
    if (!message) return null;
    const claim = await claimMessage(mailboxId, message.id, {
      expected: null,
      number: 1,
    });
    if (claim) return claim;
  }
}

async function claimMessage(
  mailboxId: string,
  messageId: string,
  step: { expected: number | null; number: number },
): Promise<Claim | null> {
  const now = new Date();
  if (!(await setProcessedAt(messageId, step.expected, now))) return null;
  const attempt = {
    number: step.number,
    claimedAt: now.getTime(),
    until: now.getTime() + LEASE_MS,
  };
  try {
    await saveAttempt(mailboxId, messageId, attempt);
  } catch (error) {
    // Nothing could bring the message back after a crash, so do not start.
    await setProcessedAt(messageId, attempt.claimedAt, null);
    throw error;
  }
  return { messageId, attempt };
}

async function settleFailure(
  mailboxId: string,
  { messageId, attempt }: Claim,
  error: unknown,
  logger: Logger,
) {
  const until = retryTime(attempt.number, Date.now());
  if (until === null) {
    await forgetAttempt(mailboxId, { messageId, attempt });
    reportGivenUp(error, messageId, logger);
    return;
  }
  logger.warn("Processing new mail failed, will retry", {
    error,
    attempt: attempt.number,
    retryAt: new Date(until),
  });
  // Saved first: until it is, the lease keeps other runs away.
  await saveAttempt(mailboxId, messageId, { ...attempt, until });
  await setProcessedAt(messageId, attempt.claimedAt, null);
}

function reportGivenUp(error: unknown, messageId: string, logger: Logger) {
  logger.error("Giving up on automating a message", { error, messageId });
  captureException(error, { extra: { messageId } });
}

async function settleWithoutAutomation(mailboxId: string) {
  const waiting = await waitingForAutomation(mailboxId);
  if (!waiting) return;
  await prisma.imapMessage.updateMany({
    where: waiting.where,
    data: { processedAt: new Date() },
  });
}

/** Null until the first sync has finished. */
async function waitingForAutomation(mailboxId: string) {
  const mailbox = await prisma.imapMailbox.findUnique({
    where: { emailAccountId: mailboxId },
    select: { initializedAt: true },
  });
  if (!mailbox?.initializedAt) return null;
  return {
    initializedAt: mailbox.initializedAt,
    where: {
      mailboxId,
      processedAt: null,
      deletedAt: null,
      uid: { not: null },
      createdAt: { gt: mailbox.initializedAt },
      folder: { role: { in: ["INBOX", "SENT"] } },
    } satisfies Prisma.ImapMessageWhereInput,
  };
}

async function setProcessedAt(
  messageId: string,
  expected: number | null,
  processedAt: Date | null,
) {
  const { count } = await prisma.imapMessage.updateMany({
    where: {
      id: messageId,
      processedAt: expected === null ? null : new Date(expected),
    },
    data: { processedAt },
  });
  return count === 1;
}

async function saveAttempt(
  mailboxId: string,
  messageId: string,
  attempt: ProcessingAttempt,
) {
  await redis.hset(attemptsKey(mailboxId), { [messageId]: attempt });
  await redis.expire(attemptsKey(mailboxId), ATTEMPTS_TTL_SECONDS);
}

async function forgetAttempt(mailboxId: string, { messageId, attempt }: Claim) {
  const saved = await redis.hget<ProcessingAttempt>(
    attemptsKey(mailboxId),
    messageId,
  );
  // A run that outlived its lease must not drop its successor's attempt.
  if (saved?.claimedAt !== attempt.claimedAt) return;
  await redis.hdel(attemptsKey(mailboxId), messageId);
}

function attemptsKey(mailboxId: string) {
  return `imap-processing-attempts:${mailboxId}`;
}

function toTime(date: Date | null) {
  return date?.getTime() ?? null;
}
