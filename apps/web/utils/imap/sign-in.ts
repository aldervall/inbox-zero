import { randomBytes } from "node:crypto";
import { APIError } from "better-auth";
import type { ImapFlow } from "imapflow";
import { after } from "next/server";
import { env } from "@/env";
import { autoJoinOrganization, betterAuthConfig } from "@/utils/auth";
import { isAllowedAuthSignupEmail } from "@/utils/auth-signup-policy";
import { assertScimUserActive } from "@/utils/auth/scim";
import { isImapProvider } from "@/utils/email/provider-types";
import { captureException, SafeError } from "@/utils/error";
import { clearAccountDisconnectedErrorIfResolved } from "@/utils/error-messages";
import { connectImap, ImapAuthenticationError } from "@/utils/imap/client";
import { getMailServerSettings, isImapEnabled } from "@/utils/imap/config";
import { startImapAccount } from "@/utils/imap/watcher";
import type { Logger } from "@/utils/logger";
import { updateAccountSeats } from "@/utils/premium/seats";
import prisma from "@/utils/prisma";
import { isDuplicateError } from "@/utils/prisma-helpers";
import {
  checkRateLimit,
  createRateLimitKey,
  hashRateLimitValue,
} from "@/utils/rate-limit";
import { redis } from "@/utils/redis";
import { INITIAL_MAIL_SPLITS } from "@/utils/split-inbox/initial-splits";

const ATTEMPT_WINDOW_SECONDS = 15 * 60;
const MAX_ATTEMPTS_PER_ADDRESS = 10;
const MAX_ATTEMPTS_PER_IP = 30;

type MailboxCredentials = {
  email: string;
  password: string;
  clientIp: string;
  logger: Logger;
};

/**
 * Signs in with an address and password that the operator's mail server
 * accepts. The first sign-in creates the user and connects the mailbox.
 */
export async function signInWithMailbox(credentials: MailboxCredentials) {
  const { password, logger } = credentials;
  if (!env.IMAP_LOGIN_ENABLED) throw notEnabledError();
  const email = await verifyMailboxCredentials(credentials);

  const mailbox = await findMailbox(email);
  if (mailbox) {
    if (!isImapProvider(mailbox.account.provider)) throw alreadyLinkedError();
    await assertUserActive(mailbox.userId);
    await updateMailboxPassword({ mailbox, password, logger });
    return { userId: mailbox.userId, emailAccountId: mailbox.id };
  }

  const userId = await findOrCreateUser(email, logger);
  const emailAccountId = await createMailbox({
    userId,
    email,
    password,
    logger,
  });
  return { userId, emailAccountId };
}

/** Adds a mailbox to a signed-in user, or stores its changed password. */
export async function connectMailbox({
  userId,
  ...credentials
}: MailboxCredentials & { userId: string }) {
  const { password, logger } = credentials;
  const email = await verifyMailboxCredentials(credentials);
  await assertUserActive(userId);

  const mailbox = await findMailbox(email);
  if (mailbox) {
    if (
      mailbox.userId !== userId ||
      !isImapProvider(mailbox.account.provider)
    ) {
      throw alreadyLinkedError();
    }
    await updateMailboxPassword({ mailbox, password, logger });
    return { emailAccountId: mailbox.id, isNewMailbox: false };
  }

  const addressOwner = await prisma.user.findUnique({
    where: { email },
    select: { id: true },
  });
  if (addressOwner && addressOwner.id !== userId) throw alreadyLinkedError();

  const emailAccountId = await createMailbox({
    userId,
    email,
    password,
    logger,
  });
  return { emailAccountId, isNewMailbox: true };
}

/** Returns the normalized address once the mail server accepts the password. */
async function verifyMailboxCredentials({
  email: rawEmail,
  password,
  clientIp,
  logger,
}: MailboxCredentials) {
  if (!isImapEnabled()) throw notEnabledError();
  const email = rawEmail.trim().toLowerCase();
  const addressKey = createRateLimitKey([
    "imap-sign-in",
    "address",
    hashRateLimitValue(email),
  ]);
  await countAttempt(
    createRateLimitKey(["imap-sign-in", "ip", hashRateLimitValue(clientIp)]),
    MAX_ATTEMPTS_PER_IP,
    logger,
  );
  await countAttempt(addressKey, MAX_ATTEMPTS_PER_ADDRESS, logger);

  let client: ImapFlow;
  try {
    client = await connectImap(
      getMailServerSettings({ username: email, password }).imap,
    );
  } catch (error) {
    if (error instanceof ImapAuthenticationError) {
      logger.warn("Mail server rejected mailbox sign-in");
      throw new SafeError("The email address or password is incorrect.", 401);
    }
    // Only the code: a library error can carry parts of the login exchange.
    logger.error("Mail server unreachable during mailbox sign-in", {
      code: getErrorCode(error),
    });
    throw new SafeError(
      "Could not reach the mail server. Please try again in a few minutes.",
      503,
    );
  }
  await client.logout().catch(() => client.close());

  await redis.del(addressKey).catch((error) => {
    logger.warn("Could not reset mailbox sign-in attempts", { error });
  });
  return email;
}

async function countAttempt(key: string, limit: number, logger: Logger) {
  const result = await checkRateLimit({
    rule: { key, limit, windowSeconds: ATTEMPT_WINDOW_SECONDS },
    logger,
  });
  if (result.limited) {
    logger.warn("Too many mailbox sign-in attempts");
    throw new SafeError(
      "Too many sign-in attempts. Please wait 15 minutes and try again.",
      429,
    );
  }
  // checkRateLimit lets requests through when it cannot count them. A counted
  // attempt always uses up at least one, so a full allowance means that Redis
  // is unavailable, and passwords must not be guessable without a limit.
  if (result.remaining >= limit) {
    throw new SafeError(
      "Sign-in is temporarily unavailable. Please try again in a few minutes.",
      503,
    );
  }
}

async function findOrCreateUser(email: string, logger: Logger) {
  const existing = await prisma.user.findUnique({
    where: { email },
    select: { id: true, accounts: { select: { provider: true } } },
  });
  if (existing) {
    // The address identifies someone who signs in another way, such as Google
    // or SSO. A mailbox password must not open that account.
    if (existing.accounts.some(({ provider }) => !isImapProvider(provider))) {
      throw alreadyLinkedError();
    }
    await assertUserActive(existing.id);
    return existing.id;
  }

  if (!isAllowedAuthSignupEmail(email)) {
    logger.warn("Blocked mailbox sign-up outside configured allowlist", {
      emailDomain: email.split("@")[1],
    });
    throw new SafeError("This email address is not allowed to sign up.", 403);
  }

  // Better Auth runs the same sign-up hooks here as for other providers.
  const { internalAdapter } = await betterAuthConfig.$context;
  const user = await internalAdapter.createUser(
    { email, name: email.split("@")[0], emailVerified: true },
    { method: "email-password" },
  );
  return user.id;
}

async function createMailbox({
  userId,
  email,
  password,
  logger,
}: {
  userId: string;
  email: string;
  password: string;
  logger: Logger;
}) {
  const emailAccountId = await prisma.account
    .create({
      data: {
        userId,
        type: "credentials",
        provider: "imap",
        providerAccountId: email,
        ...getCredentialFields(password),
        emailAccount: {
          create: {
            email,
            userId,
            mailSplits: {
              create: INITIAL_MAIL_SPLITS.map((split, order) => ({
                ...split,
                order,
              })),
            },
          },
        },
      },
      select: { emailAccount: { select: { id: true } } },
    })
    .then((account) => account.emailAccount?.id)
    .catch((error) => {
      if (isDuplicateError(error)) throw alreadyLinkedError();
      throw error;
    });
  if (!emailAccountId) throw new Error("Mailbox was not created");

  if (env.AUTO_JOIN_ORGANIZATION_ENABLED) {
    await autoJoinOrganization(emailAccountId).catch((error) => {
      logger.error("Error auto-joining organization", { error });
      captureException(error, { extra: { userId } });
    });
  }
  await updateAccountSeats({ userId }).catch((error) => {
    logger.error("Error updating premium account seats", { error });
    captureException(error, { extra: { userId } });
  });

  startSync(emailAccountId, logger);
  logger.info("Connected mailbox", { userId, emailAccountId });
  return emailAccountId;
}

async function updateMailboxPassword({
  mailbox,
  password,
  logger,
}: {
  mailbox: { id: string; userId: string; accountId: string };
  password: string;
  logger: Logger;
}) {
  await prisma.account.update({
    where: { id: mailbox.accountId, userId: mailbox.userId, provider: "imap" },
    data: getCredentialFields(password),
  });
  await clearAccountDisconnectedErrorIfResolved({
    userId: mailbox.userId,
    logger,
  });
  startSync(mailbox.id, logger);
}

function getCredentialFields(password: string) {
  return {
    // Accounts without an access token count as disconnected. IMAP has none, so
    // this marker only says that the stored password is current.
    access_token: randomBytes(32).toString("hex"),
    refresh_token: password,
    disconnectedAt: null,
  };
}

function findMailbox(email: string) {
  return prisma.emailAccount.findUnique({
    where: { email },
    select: {
      id: true,
      userId: true,
      accountId: true,
      account: { select: { provider: true } },
    },
  });
}

async function assertUserActive(userId: string) {
  try {
    await assertScimUserActive(userId);
  } catch (error) {
    if (error instanceof APIError) throw new SafeError(error.message, 403);
    throw error;
  }
}

function startSync(emailAccountId: string, logger: Logger) {
  after(async () => {
    try {
      await startImapAccount(emailAccountId);
    } catch (error) {
      logger.error("Could not start mailbox sync", { emailAccountId, error });
      captureException(error, { emailAccountId });
    }
  });
}

function notEnabledError() {
  return new SafeError("Mailbox passwords are not enabled here.", 403);
}

function alreadyLinkedError() {
  return new SafeError(
    "This email address is already connected in another way. Sign in the way you did before.",
    409,
  );
}

function getErrorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "unknown";
}
