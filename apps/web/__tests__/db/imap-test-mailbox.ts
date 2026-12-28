import type { ImapFlow } from "imapflow";
import { ImapProvider } from "@/utils/email/imap";
import { connectImap, type ImapSettings } from "@/utils/imap/client";
import { syncImapMailbox } from "@/utils/imap/sync";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const port = Number(process.env.IMAP_TEST_PORT);

/** Needs the Dovecot described in imap-sync.test.ts. */
export const imapTestsEnabled = Boolean(process.env.RUN_DB_TESTS && port);

export type TestMailbox = Awaited<ReturnType<typeof createTestMailbox>>;

/** A fresh mailbox on the test server, connected to its own test user. */
export async function createTestMailbox(userId: string) {
  await prisma.user.deleteMany({ where: { id: userId } });
  const email = `${crypto.randomUUID()}@example.com`;
  const logger = createScopedLogger("test/imap");
  const settings: ImapSettings = {
    host: "127.0.0.1",
    port,
    username: email,
    password: "testpass",
    allowSelfSignedCertificate: true,
  };
  await prisma.user.create({ data: { id: userId, email } });
  const account = await prisma.account.create({
    data: { userId, provider: "imap", providerAccountId: email },
  });
  await prisma.emailAccount.create({
    data: { id: email, email, userId, accountId: account.id },
  });
  const provider = new ImapProvider({
    emailAccountId: email,
    email,
    accessToken: "marker",
    settings: {
      imap: settings,
      smtp: { host: "127.0.0.1", port: 1, username: "", password: "" },
    },
    logger,
  });
  // Stands in for another mail program.
  const client = await connectImap(settings);

  return {
    email,
    logger,
    provider,
    client,
    sync: () => syncImapMailbox({ mailboxId: email, settings, logger }),
    append: (path: string, message: TestMessage) =>
      client.append(path, toSource(message, email), message.flags),
    async subjectsOn(path: string) {
      const fresh: ImapFlow = await connectImap(settings);
      try {
        const lock = await fresh.getMailboxLock(path, { readOnly: true });
        try {
          const { mailbox } = fresh;
          if (mailbox === false || mailbox.exists === 0) return [];
          const found = await fresh.fetchAll("1:*", { envelope: true });
          return found.map((message) => message.envelope?.subject).sort();
        } finally {
          lock.release();
        }
      } finally {
        await fresh.logout();
      }
    },
    async close() {
      await client.logout();
      await prisma.user.deleteMany({ where: { id: userId } });
    },
  };
}

type TestMessage = {
  id: string;
  from?: string;
  to?: string;
  cc?: string;
  date?: Date;
  body?: string;
  html?: boolean;
  /** Sends the body base64-encoded, as many mail programs do. */
  encoded?: boolean;
  replyTo?: string;
  headers?: string[];
  flags?: string[];
};

function toSource(message: TestMessage, email: string) {
  const body = message.body ?? "Hello";
  return [
    `Message-ID: <${message.id}@example.org>`,
    `From: ${message.from ?? "Anna <anna@example.org>"}`,
    `To: ${message.to ?? email}`,
    ...(message.cc ? [`Cc: ${message.cc}`] : []),
    `Subject: ${message.id}`,
    `Date: ${(message.date ?? new Date()).toUTCString()}`,
    ...(message.replyTo
      ? [
          `In-Reply-To: <${message.replyTo}@example.org>`,
          `References: <${message.replyTo}@example.org>`,
        ]
      : []),
    ...(message.headers ?? []),
    `Content-Type: text/${message.html ? "html" : "plain"}; charset=utf-8`,
    `Content-Transfer-Encoding: ${message.encoded ? "base64" : "8bit"}`,
    "",
    message.encoded ? Buffer.from(body).toString("base64") : body,
    "",
  ].join("\r\n");
}
