import type { ImapFlow } from "imapflow";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  connectImap,
  type ImapSettings,
  withImapConnection,
} from "@/utils/imap/client";
import { ImapMailboxClient } from "@/utils/imap/mailbox";
import { syncImapMailbox } from "@/utils/imap/sync";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

// Needs a disposable Dovecot that accepts any user:
// docker run -e USER_PASSWORD=testpass -p 127.0.0.1:31993:31993 dovecot/dovecot
const port = Number(process.env.IMAP_TEST_PORT);
const logger = createScopedLogger("test/imap-sync");
const userId = "imap-sync-db-user";

describe.skipIf(!process.env.RUN_DB_TESTS || !port)("IMAP mailbox sync", () => {
  let mailboxId: string;
  let settings: ImapSettings;
  let client: ImapFlow;

  beforeEach(async () => {
    await client?.logout();
    await prisma.user.deleteMany({ where: { id: userId } });
    // The server creates a mailbox per user name, so every test starts empty.
    const username = `${crypto.randomUUID()}@example.com`;
    mailboxId = username;
    settings = {
      host: "127.0.0.1",
      port,
      username,
      password: "testpass",
      allowSelfSignedCertificate: true,
    };
    await prisma.user.create({ data: { id: userId, email: username } });
    const account = await prisma.account.create({
      data: { userId, provider: "imap", providerAccountId: username },
    });
    await prisma.emailAccount.create({
      data: { id: mailboxId, email: username, userId, accountId: account.id },
    });
    client = await connectImap(settings);
  });

  afterAll(async () => {
    await client?.logout();
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("indexes headers, flags, previews and folder roles", async () => {
    await append("INBOX", {
      id: "a",
      subject: "=?UTF-8?Q?R=C3=A4kning_f=C3=B6r_december?=",
      body: "Hej!\r\n\r\nH=C3=A4r =C3=A4r din faktura.",
      encoding: "quoted-printable",
      flags: ["\\Seen", "\\Flagged"],
    });
    await sync();

    const [message] = await messages();
    expect(message).toMatchObject({
      subject: "Räkning för december",
      from: '"Anna Å" <anna@example.org>',
      snippet: "Hej! Här är din faktura.",
      rfc822MessageId: "<a@example.org>",
      seen: true,
      flagged: true,
      hasAttachment: false,
    });
    expect(message.folder?.role).toBe("INBOX");
    const roles = await prisma.imapFolder.findMany({ where: { mailboxId } });
    expect(roles.map((folder) => folder.role).sort()).toEqual([
      "DRAFT",
      "INBOX",
      "SENT",
      "SPAM",
      "TRASH",
    ]);
  });

  it("groups replies into one thread whatever order they are indexed in", async () => {
    await append("Sent", { id: "reply", references: ["root"] });
    await sync();
    await append("INBOX", { id: "root" });
    await append("INBOX", { id: "reply-2", references: ["root", "reply"] });
    await append("INBOX", { id: "unrelated" });
    await sync();

    const threads = Map.groupBy(await messages(), (row) => row.threadId);
    expect([...threads.values()].map((rows) => rows.length).sort()).toEqual([
      1, 3,
    ]);
  });

  it("keeps a message's id and labels when another client moves it", async () => {
    await append("INBOX", { id: "a" });
    await sync();
    const [before] = await messages();
    await prisma.imapMessage.update({
      where: { id: before.id },
      data: { labelIds: ["label"] },
    });

    await inFolder("INBOX", () => client.messageMove("1:*", "Trash"));
    await sync();

    const after = await messages();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      id: before.id,
      labelIds: ["label"],
      deletedAt: null,
    });
    expect(after[0].folder?.role).toBe("TRASH");
    expect(after[0].revision).toBeGreaterThan(before.revision);
  });

  it("records flag changes and deletions made by another client", async () => {
    await append("INBOX", { id: "a" });
    await append("INBOX", { id: "b" });
    await sync();
    const [a, b] = await messages();

    await inFolder("INBOX", async () => {
      await client.messageFlagsAdd("1", ["\\Seen"]);
      await client.messageDelete("2");
    });
    await sync();

    const byId = new Map((await messages()).map((row) => [row.id, row]));
    expect(byId.get(a.id)).toMatchObject({ seen: true, deletedAt: null });
    expect(byId.get(b.id)?.deletedAt).toBeInstanceOf(Date);
    expect(byId.get(a.id)?.revision).toBeGreaterThan(b.revision);
  });

  it("never expunges mail that another client marked deleted", async () => {
    await append("INBOX", { id: "a" });
    await sync();
    await withImapConnection(mailboxId, settings, async (shared) => {
      const lock = await shared.getMailboxLock("INBOX");
      lock.release();
    });
    await inFolder("INBOX", () => client.messageFlagsAdd("1", ["\\Deleted"]));
    await sync();
    const status = await client.status("INBOX", { messages: true });
    expect(status).toMatchObject({ messages: 1 });
  });

  it("does not touch the index or mark mail read when nothing changed", async () => {
    await append("INBOX", { id: "a" });
    await sync();
    const before = await revision();
    await sync();
    expect(await revision()).toBe(before);
    const seen = await inFolder("INBOX", () => client.search({ seen: true }));
    expect(seen).toEqual([]);
  });

  it("imports a mailbox larger than one batch without gaps", async () => {
    await append("INBOX", { id: "bulk" });
    await inFolder("INBOX", async () => {
      for (let doubling = 0; doubling < 8; doubling++) {
        await client.messageCopy("1:*", "INBOX");
      }
    });
    await Promise.all([sync(), sync()]);
    const rows = await messages();
    expect(rows).toHaveLength(256);
    expect(new Set(rows.map((row) => row.revision)).size).toBe(256);
    expect(await revision()).toBe(BigInt(256));
  }, 30_000);

  it("keeps syncing past a message with a hostile Message-ID", async () => {
    await append("INBOX", { id: "x".repeat(6000) });
    await append("INBOX", { id: "ok" });
    await sync();

    const rows = await messages();
    expect(rows).toHaveLength(2);
    expect(rows[0].rfc822MessageId?.length).toBeLessThan(100);
  });

  it("does not index mail that another program marked deleted", async () => {
    await append("INBOX", { id: "gone", flags: ["\\Deleted"] });
    await append("INBOX", { id: "kept" });
    await sync();

    const rows = await messages();
    expect(rows.map((row) => row.rfc822MessageId)).toEqual([
      "<kept@example.org>",
    ]);
  });

  it("does not touch mail in a folder that was recreated since the sync", async () => {
    await client.mailboxCreate("Work");
    await append("Work", { id: "old" });
    await sync();
    const [old] = await messages();
    await client.mailboxDelete("Work");
    // The numbering is based on the time in seconds.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await client.mailboxCreate("Work");
    await append("Work", { id: "new" });

    const mailbox = new ImapMailboxClient(mailboxId, {
      imap: settings,
      smtp: { host: "", port: 465, username: "", password: "" },
    });
    await expect(mailbox.remove(old)).rejects.toThrow(/folder changed/);
    await expect(mailbox.setFlag([old], "seen", true)).rejects.toThrow(
      /folder changed/,
    );
    await expect(mailbox.getSource(old)).rejects.toThrow(/folder changed/);

    await sync();
    const rows = await messages();
    const present = rows.filter((row) => !row.deletedAt);
    expect(present).toMatchObject([
      { rfc822MessageId: "<new@example.org>", seen: false },
    ]);
  });

  it("survives overlapping flag and label updates", async () => {
    for (let i = 0; i < 20; i++) await append("INBOX", { id: `m${i}` });
    await sync();
    const ids = (await messages()).map((row) => row.id);

    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        i % 2
          ? prisma.imapMessage.updateMany({
              where: { id: { in: ids } },
              data: { flagged: i % 4 === 1 },
            })
          : prisma.imapMessage.update({
              where: { id: ids[i % ids.length] },
              data: { labelIds: { push: `l${i}` } },
            }),
      ),
    );
    expect(await prisma.imapMessage.count({ where: { mailboxId } })).toBe(20);
  });

  function sync() {
    return syncImapMailbox({ mailboxId, settings, logger });
  }

  function messages() {
    return prisma.imapMessage.findMany({
      where: { mailboxId },
      include: { folder: true },
      orderBy: { uid: "asc" },
    });
  }

  async function revision() {
    const mailbox = await prisma.imapMailbox.findUniqueOrThrow({
      where: { emailAccountId: mailboxId },
    });
    return mailbox.revision;
  }

  async function inFolder<T>(path: string, task: () => Promise<T>) {
    const lock = await client.getMailboxLock(path);
    try {
      return await task();
    } finally {
      lock.release();
    }
  }

  function append(
    path: string,
    message: {
      id: string;
      subject?: string;
      body?: string;
      encoding?: string;
      references?: string[];
      flags?: string[];
    },
  ) {
    const references = message.references?.map((id) => `<${id}@example.org>`);
    const source = [
      `Message-ID: <${message.id}@example.org>`,
      "From: =?UTF-8?Q?Anna_=C3=85?= <anna@example.org>",
      "To: me@example.com",
      `Subject: ${message.subject ?? message.id}`,
      "Date: Mon, 28 Dec 2026 08:00:00 +0100",
      ...(references
        ? [
            `References: ${references.join(" ")}`,
            `In-Reply-To: ${references.at(-1)}`,
          ]
        : []),
      "Content-Type: text/plain; charset=utf-8",
      `Content-Transfer-Encoding: ${message.encoding ?? "7bit"}`,
      "",
      message.body ?? "Hello",
    ].join("\r\n");
    return client.append(path, source, message.flags);
  }
});
