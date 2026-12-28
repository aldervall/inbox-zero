import { connect, createServer, type Server, type Socket } from "node:net";
import type { ImapFlow } from "imapflow";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { connectImap, type ImapSettings } from "@/utils/imap/client";
import { getMailServerSettings, isImapEnabled } from "@/utils/imap/config";
import { processNewImapMail } from "@/utils/imap/process-new-mail";
import { syncImapMailbox } from "@/utils/imap/sync";
import {
  startImapAccount,
  startImapWatcher,
  stopImapWatcher,
} from "@/utils/imap/watcher";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";
import { processHistoryItem } from "@/utils/webhook/process-history-item";

// Needs the Dovecot from imap-sync.test.ts.
const port = Number(process.env.IMAP_TEST_PORT);
const logger = createScopedLogger("test/imap-new-mail");
const userId = "imap-new-mail-db-user";

const { hashes, locks } = vi.hoisted(() => ({
  hashes: new Map<string, Record<string, any>>(),
  locks: new Map<string, unknown>(),
}));

vi.mock("@/utils/redis", () => ({
  redis: {
    set: async (key: string, value: unknown, options?: { nx?: boolean }) => {
      if (options?.nx && locks.has(key)) return null;
      locks.set(key, value);
      return "OK";
    },
    get: async (key: string) => locks.get(key) ?? null,
    del: async (key: string) => Number(locks.delete(key)),
    eval: async (_script: string, keys: string[]) =>
      Number(locks.delete(keys[0])),
    expire: async () => 1,
    hset: async (key: string, fields: Record<string, unknown>) => {
      hashes.set(key, { ...hashes.get(key), ...structuredClone(fields) });
    },
    hget: async (key: string, field: string) =>
      hashes.get(key)?.[field] ?? null,
    hgetall: async (key: string) => structuredClone(hashes.get(key) ?? null),
    hlen: async (key: string) => Object.keys(hashes.get(key) ?? {}).length,
    hdel: async (key: string, field: string) => {
      delete hashes.get(key)?.[field];
    },
  },
}));
vi.mock("@/utils/webhook/process-history-item", () => ({
  processHistoryItem: vi.fn(),
}));
vi.mock("@/utils/imap/config", () => ({
  isImapEnabled: vi.fn(() => true),
  getMailServerSettings: vi.fn(),
}));
vi.mock("@/utils/mailbox-push", () => ({ notifyMailboxChanged: vi.fn() }));

describe.skipIf(!process.env.RUN_DB_TESTS || !port)(
  "new IMAP mail",
  { timeout: 30_000 },
  () => {
    let mailboxId: string;
    let settings: ImapSettings;
    let client: ImapFlow;

    beforeEach(async () => {
      hashes.clear();
      locks.clear();
      vi.clearAllMocks();
      vi.mocked(processHistoryItem).mockReset();
      vi.mocked(isImapEnabled).mockReturnValue(true);
      await client?.logout();
      await prisma.user.deleteMany({ where: { id: userId } });
      mailboxId = `${crypto.randomUUID()}@example.com`;
      settings = {
        host: "127.0.0.1",
        port,
        username: mailboxId,
        password: "testpass",
        allowSelfSignedCertificate: true,
      };
      vi.mocked(getMailServerSettings).mockImplementation((credentials) => ({
        imap: { ...settings, ...credentials },
        smtp: { ...settings, ...credentials },
      }));
      await prisma.user.create({
        data: {
          id: userId,
          email: mailboxId,
          aiApiKey: "test-key",
          premium: {
            create: {
              tier: "PROFESSIONAL_ANNUALLY",
              stripeSubscriptionStatus: "active",
            },
          },
        },
      });
      const account = await prisma.account.create({
        data: {
          userId,
          provider: "imap",
          providerAccountId: mailboxId,
          access_token: crypto.randomUUID(),
          refresh_token: "testpass",
        },
      });
      await prisma.emailAccount.create({
        data: {
          id: mailboxId,
          email: mailboxId,
          userId,
          accountId: account.id,
        },
      });
      await prisma.rule.create({
        data: { name: "Test", instructions: "Any", emailAccountId: mailboxId },
      });
      client = await connectImap(settings);
    });

    afterAll(async () => {
      await client?.logout();
      await prisma.user.deleteMany({ where: { id: userId } });
    });

    describe("processing", () => {
      it("automates later inbox and sent mail once, but nothing from the first sync", async () => {
        await append("INBOX", "old");
        await sync();
        await processNewImapMail({ emailAccountId: mailboxId, logger });
        expect(processedSubjects()).toEqual([]);

        await append("INBOX", "received");
        await append("Sent", "sent");
        await append("Junk", "junk");
        await sync();
        await processNewImapMail({ emailAccountId: mailboxId, logger });
        await processNewImapMail({ emailAccountId: mailboxId, logger });

        expect(processedSubjects().sort()).toEqual(["received", "sent"]);
        expect(
          await prisma.imapMessage.count({
            where: { mailboxId, processedAt: null },
          }),
        ).toBe(0);
      });

      it("shares messages between two processes without overlap", async () => {
        await sync();
        for (const id of ["1", "2", "3", "4", "5", "6"]) {
          await append("INBOX", id);
        }
        await sync();
        vi.mocked(processHistoryItem).mockImplementation(
          () => new Promise((resolve) => setTimeout(resolve, 20)),
        );
        // A second copy of the module stands in for another server process.
        vi.resetModules();
        const other = await import("@/utils/imap/process-new-mail");
        const otherItem = vi.mocked(
          (await import("@/utils/webhook/process-history-item"))
            .processHistoryItem,
        );
        otherItem.mockImplementation(
          () => new Promise((resolve) => setTimeout(resolve, 20)),
        );
        await Promise.all([
          processNewImapMail({ emailAccountId: mailboxId, logger }),
          other.processNewImapMail({ emailAccountId: mailboxId, logger }),
        ]);

        const seen = [
          ...processedSubjects(),
          ...(otherItem === vi.mocked(processHistoryItem)
            ? []
            : otherItem.mock.calls.map(([item]) => item.message?.subject)),
        ];
        expect(seen.sort()).toEqual(["1", "2", "3", "4", "5", "6"]);
      });

      it("retries a failing message later, five times at most, without holding up others", async () => {
        await sync();
        await append("INBOX", "broken");
        await append("INBOX", "fine");
        await sync();
        vi.mocked(processHistoryItem).mockImplementation(async (item) => {
          if (item.message?.subject === "broken") throw new Error("AI is down");
        });

        await processNewImapMail({ emailAccountId: mailboxId, logger });
        await processNewImapMail({ emailAccountId: mailboxId, logger });
        expect(processedSubjects().sort()).toEqual(["broken", "fine"]);

        for (let run = 0; run < 10; run++) {
          expireAttempts();
          await processNewImapMail({ emailAccountId: mailboxId, logger });
        }
        expect(processedSubjects().filter((s) => s === "broken")).toHaveLength(
          6,
        );
        expect(attempts()).toEqual({});
      });

      it("picks up a message whose run died", async () => {
        await sync();
        await append("INBOX", "interrupted");
        await sync();
        const row = await prisma.imapMessage.findFirstOrThrow({
          where: { mailboxId },
        });
        const claimedAt = new Date();
        await prisma.imapMessage.update({
          where: { id: row.id },
          data: { processedAt: claimedAt },
        });
        hashes.set(attemptsKey(), {
          [row.id]: {
            number: 1,
            claimedAt: claimedAt.getTime(),
            until: Date.now() + 60_000,
          },
        });

        await processNewImapMail({ emailAccountId: mailboxId, logger });
        expect(processedSubjects()).toEqual([]);

        expireAttempts();
        await processNewImapMail({ emailAccountId: mailboxId, logger });
        expect(processedSubjects()).toEqual(["interrupted"]);
        expect(attempts()).toEqual({});
      });

      it("leaves mail alone that arrived before the first rule existed", async () => {
        await prisma.rule.deleteMany({ where: { emailAccountId: mailboxId } });
        await sync();
        await append("INBOX", "before");
        await sync();
        await processNewImapMail({ emailAccountId: mailboxId, logger });

        await prisma.rule.create({
          data: { name: "New", instructions: "Any", emailAccountId: mailboxId },
        });
        await append("INBOX", "after");
        await sync();
        await processNewImapMail({ emailAccountId: mailboxId, logger });
        expect(processedSubjects()).toEqual(["after"]);
      });
    });

    describe("watcher", () => {
      let proxy: Awaited<ReturnType<typeof startProxy>>;

      beforeEach(async () => {
        proxy = await startProxy();
        settings.port = proxy.port;
        // Stands in for the internal route, which needs a running server.
        vi.stubGlobal(
          "fetch",
          vi.fn(async (_url, init) => {
            const { emailAccountId } = JSON.parse(init.body);
            processNewImapMail({ emailAccountId, logger }).catch(() => null);
            return new Response("{}");
          }),
        );
      });

      afterEach(async () => {
        stopImapWatcher();
        proxy.drop();
        await proxy.close();
        vi.unstubAllGlobals();
      });

      it("processes mail within seconds of its arrival", async () => {
        startImapAccount(mailboxId);
        startImapAccount(mailboxId);
        await synced();
        await append("INBOX", "fresh");
        await vi.waitFor(
          () => expect(processedSubjects()).toEqual(["fresh"]),
          5000,
        );
        // One waits for changes and one is shared by everything else.
        expect(proxy.connections()).toBe(2);
      });

      it("reconnects after the server drops the session", async () => {
        startImapAccount(mailboxId);
        await synced();
        proxy.drop();
        await append("INBOX", "after the drop");
        await vi.waitFor(
          () => expect(processedSubjects()).toEqual(["after the drop"]),
          15_000,
        );
      });

      it("backs off during an outage and recovers when woken", async () => {
        await proxy.close();
        startImapAccount(mailboxId);
        await new Promise((resolve) => setTimeout(resolve, 4000));
        expect(vi.mocked(getMailServerSettings).mock.calls.length).toBeLessThan(
          6,
        );

        settings.port = port;
        startImapAccount(mailboxId);
        await synced();
      });

      it("disconnects an account with a refused password and asks only once", async () => {
        await prisma.account.updateMany({
          where: { userId },
          data: { refresh_token: "wrong" },
        });
        startImapAccount(mailboxId);
        await vi.waitFor(async () => {
          const account = await prisma.account.findFirstOrThrow({
            where: { userId },
          });
          expect(account.disconnectedAt).not.toBeNull();
          expect(account.refresh_token).toBeNull();
        }, 15_000);
        await vi.waitFor(() =>
          expect(globalThis.imapWatcherRegistry?.accounts.size).toBe(0),
        );
        startImapAccount(mailboxId);
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(proxy.connections()).toBe(1);
      });

      it("finds connected accounts at startup, and only when IMAP is enabled", async () => {
        vi.mocked(isImapEnabled).mockReturnValue(false);
        startImapWatcher();
        expect(globalThis.imapWatcherRegistry?.supervisor).toBeUndefined();

        vi.mocked(isImapEnabled).mockReturnValue(true);
        startImapWatcher();
        await synced();
      });
    });

    function sync() {
      return syncImapMailbox({ mailboxId, settings, logger });
    }

    async function synced() {
      await vi.waitFor(async () => {
        const mailbox = await prisma.imapMailbox.findUnique({
          where: { emailAccountId: mailboxId },
        });
        expect(mailbox?.initializedAt).toBeTruthy();
      }, 15_000);
    }

    async function append(folder: string, subject: string) {
      const content = [
        "From: Anna <anna@example.org>",
        `To: ${mailboxId}`,
        `Subject: ${subject}`,
        `Message-ID: <${crypto.randomUUID()}@example.org>`,
        "",
        "Hello",
      ].join("\r\n");
      await client.append(folder, content);
    }

    function processedSubjects() {
      return vi
        .mocked(processHistoryItem)
        .mock.calls.map(([item]) => item.message?.subject);
    }

    function attemptsKey() {
      return `imap-processing-attempts:${mailboxId}`;
    }

    function attempts() {
      return hashes.get(attemptsKey()) ?? {};
    }

    function expireAttempts() {
      for (const attempt of Object.values(attempts())) attempt.until = 0;
    }
  },
);

/** Counts the connections to the mail server, and can cut them. */
async function startProxy() {
  const sockets = new Set<Socket>();
  let count = 0;
  const server: Server = createServer((incoming) => {
    count++;
    const outgoing = connect(port, "127.0.0.1");
    for (const socket of [incoming, outgoing]) {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        sockets.delete(socket);
        incoming.destroy();
        outgoing.destroy();
      });
    }
    incoming.pipe(outgoing).pipe(incoming);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  return {
    port: address.port,
    connections: () => count,
    drop: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}
