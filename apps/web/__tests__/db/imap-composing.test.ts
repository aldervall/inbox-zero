import { randomBytes } from "node:crypto";
import type { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { ImapProvider } from "@/utils/email/imap";
import { connectImap, type ImapSettings } from "@/utils/imap/client";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

// Needs the servers described in imap-provider.test.ts.
const imapPort = Number(process.env.IMAP_TEST_PORT);
const smtpPort = Number(process.env.SMTP_TEST_PORT);
const mailpitUrl = process.env.MAILPIT_TEST_URL;
const logger = createScopedLogger("test/imap-composing");
const userId = "imap-composing-db-user";
const enabled =
  process.env.RUN_DB_TESTS && imapPort && smtpPort && Boolean(mailpitUrl);
const MB = 1024 * 1024;

describe.skipIf(!enabled)(
  "composing in an IMAP mailbox",
  {
    timeout: 60_000,
  },
  () => {
    let email: string;
    let settings: ImapSettings;
    let client: ImapFlow;
    let provider: ImapProvider;

    beforeEach(async () => {
      await client?.logout();
      await prisma.user.deleteMany({ where: { id: userId } });
      email = `${crypto.randomUUID()}@example.com`;
      settings = {
        host: "127.0.0.1",
        port: imapPort,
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
      client = await connectImap(settings);
      provider = new ImapProvider({
        emailAccountId: email,
        email,
        accessToken: "token",
        settings: {
          imap: settings,
          smtp: {
            host: "127.0.0.1",
            port: smtpPort,
            username: email,
            password: "testpass",
            allowInsecure: true,
          },
        },
        logger,
      });
    });

    afterAll(async () => {
      await client?.logout();
      await prisma.user.deleteMany({ where: { id: userId } });
    });

    it.each([
      ["Åsa Öberg-Ärlig", "Åsa Öberg-Ärlig"],
      ['Berg, "Ann" Anna', "Berg, Ann Anna"],
      [
        "Eve\r\nBcc: victim@example.org",
        undefined, // Looks like an address, so it is not used as a name.
      ],
      ["Eve\r\nX-Injected: yes", "Eve X-Injected: yes"],
    ])("sends with the name %j, also from an edited draft", async (name, shown) => {
      await prisma.emailAccount.update({
        where: { id: email },
        data: { name },
      });

      const { id } = await provider.createDraft({
        to: "to@example.org",
        subject: "First",
        messageHtml: "<p>Hi</p>",
      });
      await provider.updateDraft(id, { subject: "Named" });
      await provider.sendDraft(id);

      const { mail, envelopeFrom } = await delivered();
      expect(mail.from?.value).toEqual([{ address: email, name: shown ?? "" }]);
      expect(mail.headers.has("x-injected")).toBe(false);
      expect(envelopeFrom).toBe(email);
    });

    it("falls back to the user's name", async () => {
      await prisma.user.update({
        where: { id: userId },
        data: { name: "Åsa Öberg" },
      });
      await provider.sendEmail({
        to: "to@example.org",
        subject: "Hi",
        messageText: "Hi",
      });
      const { mail } = await delivered();
      expect(mail.from?.value[0].name).toBe("Åsa Öberg");
    });

    it("carries nearly 15 MB through edits and sending, and refuses more", async () => {
      const { id } = await provider.createDraft({
        to: "to@example.org",
        subject: "Big",
        messageHtml: "<p>Hi</p>",
      });
      const files = [file("one.bin", 10 * MB), file("två.bin", 4.9 * MB)];
      for (const each of files) await provider.addDraftAttachment(id, each);
      await provider.updateDraft(id, { subject: "Bigger" });
      const before = await draftsOnServer();

      await expect(
        provider.addDraftAttachment(id, file("three.bin", MB)),
      ).rejects.toThrow("15 MB");

      expect(before).toHaveLength(1);
      expect(await draftsOnServer()).toEqual(before);
      expect(
        (await provider.getDraftAttachments(id))?.attachments,
      ).toHaveLength(2);

      await provider.sendDraft(id);

      const { mail } = await delivered();
      expect(mail.subject).toBe("Bigger");
      expect(mail.attachments.map((part) => part.filename)).toEqual([
        "one.bin",
        "två.bin",
      ]);
      for (const [index, part] of mail.attachments.entries()) {
        expect(part.content.equals(files[index].content)).toBe(true);
      }
      expect(await draftsOnServer()).toEqual([]);
    });

    /** The uids in Drafts, which change whenever a draft is stored again. */
    async function draftsOnServer() {
      const lock = await client.getMailboxLock("Drafts", { readOnly: true });
      try {
        await client.noop();
        return (await client.search({ all: true }, { uid: true })) || [];
      } finally {
        lock.release();
      }
    }

    async function delivered() {
      const query = encodeURIComponent(`from:"${email}"`);
      const list = await fetch(`${mailpitUrl}/api/v1/search?query=${query}`);
      const { messages } = (await list.json()) as {
        messages: { ID: string }[];
      };
      expect(messages).toHaveLength(1);
      const url = `${mailpitUrl}/api/v1/message/${messages[0].ID}`;
      const [detail, raw] = await Promise.all([
        fetch(url),
        fetch(`${url}/raw`),
      ]);
      const { ReturnPath } = (await detail.json()) as { ReturnPath: string };
      return {
        envelopeFrom: ReturnPath,
        mail: await simpleParser(Buffer.from(await raw.arrayBuffer())),
      };
    }
  },
);

function file(filename: string, bytes: number) {
  const content = randomBytes(Math.floor(bytes));
  return {
    id: filename.replace(/\W/g, "-"),
    filename,
    mimeType: "application/octet-stream",
    size: content.length,
    disposition: "attachment" as const,
    content,
  };
}
