"use server";

import { createSafeActionClient } from "next-safe-action";
import { cookies, headers } from "next/headers";
import { mailboxCredentialsBody } from "@/utils/actions/imap.validation";
import { actionClientUser } from "@/utils/actions/safe-action";
import { betterAuthConfig } from "@/utils/auth";
import {
  captureException,
  SafeError,
  UNEXPECTED_ACTION_ERROR_MESSAGE,
} from "@/utils/error";
import { connectMailbox, signInWithMailbox } from "@/utils/imap/sign-in";
import { createScopedLogger } from "@/utils/logger";
import { buildMobileSessionCookie } from "@/utils/mobile-auth/session-cookie";
import { getClientIp } from "@/utils/rate-limit";

const logger = createScopedLogger("actions/imap");

// The shared clients all require a session, which does not exist yet here.
const signInClient = createSafeActionClient({
  defaultValidationErrorsShape: "flattened",
  handleServerError(error) {
    if (error instanceof SafeError) return error.message;
    logger.error("Mailbox sign-in failed", { error });
    captureException(error);
    return UNEXPECTED_ACTION_ERROR_MESSAGE;
  },
});

export const signInWithMailboxAction = signInClient
  .inputSchema(mailboxCredentialsBody)
  .action(async ({ parsedInput: { email, password } }) => {
    const { userId, emailAccountId } = await signInWithMailbox({
      email,
      password,
      clientIp: getClientIp(await headers()),
      logger,
    });
    await startSession(userId);
    logger.info("Signed in with mailbox", { userId, emailAccountId });
  });

export const connectMailboxAction = actionClientUser
  .metadata({ name: "connectMailbox" })
  .inputSchema(mailboxCredentialsBody)
  .action(
    async ({
      ctx: { userId, logger: actionLogger },
      parsedInput: { email, password },
    }) =>
      connectMailbox({
        userId,
        email,
        password,
        clientIp: getClientIp(await headers()),
        logger: actionLogger,
      }),
  );

async function startSession(userId: string) {
  const authContext = await betterAuthConfig.$context;
  const session = await authContext.internalAdapter.createSession(
    userId,
    false,
    {},
  );
  const { name, value, options } = await buildMobileSessionCookie({
    authContext,
    expiresAt: session.expiresAt,
    sessionToken: session.token,
  });

  const cookieStore = await cookies();
  cookieStore.set(name, value, options);
  // The cached copy of an earlier session would otherwise be served for minutes.
  const { sessionData } = authContext.authCookies;
  cookieStore.set(sessionData.name, "", {
    domain: options.domain,
    path: options.path,
    secure: options.secure,
    httpOnly: options.httpOnly,
    sameSite: options.sameSite,
    maxAge: 0,
  });
}
