import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { ImapFlow } from "imapflow";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ImapProvider } from "@/utils/email/imap";
import { searchBulkInboxActionPage } from "@/utils/bulk-inbox-action/search";
import { DraftNotFoundError, isOutlookItemNotFoundError } from "@/utils/error";
import {
  connectImap,
  ImapAuthenticationError,
  type ImapSettings,
} from "@/utils/imap/client";
import { ImapMailboxClient } from "@/utils/imap/mailbox";
import { syncImapMailbox } from "@/utils/imap/sync";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

// Needs the Dovecot from imap-sync.test.ts and a Mailpit that captures mail:
// docker run -p 127.0.0.1:31025:1025 -p 127.0.0.1:38025:8025 axllent/mailpit
const imapPort = Number(process.env.IMAP_TEST_PORT);
const smtpPort = Number(process.env.SMTP_TEST_PORT);
const mailpitUrl = process.env.MAILPIT_TEST_URL;
const logger = createScopedLogger("test/imap-provider");
const userId = "imap-provider-db-user";
const enabled =
  process.env.RUN_DB_TESTS && imapPort && smtpPort && Boolean(mailpitUrl);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

// The server slows down logins after a wrong password, from any test.
describe.skipIf(!enabled)("IMAP provider", { timeout: 20_000 }, () => {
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
    provider = createProvider();
  });

  afterAll(async () => {
    await client?.logout();
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  describe("moving mail", () => {
    it("archives, unarchives, trashes and restores under one id", async () => {
      await append("INBOX", { id: "a" });
      await sync();
      const { id, threadId } = await only();

      await provider.archiveMessage(id);
      expect(await server("Archive")).toEqual(["<a@example.org>"]);
      expect(await server("INBOX")).toEqual([]);
      expect((await provider.getMessage(id)).labelIds).toContain("ARCHIVE");

      await provider.unarchiveThread(threadId);
      expect(await server("INBOX")).toEqual(["<a@example.org>"]);

      await provider.trashThread(threadId);
      expect(await server("Trash")).toEqual(["<a@example.org>"]);

      await provider.untrashThread(threadId);
      expect(await server("INBOX")).toEqual(["<a@example.org>"]);

      await sync();
      expect((await only()).id).toBe(id);
      expect((await provider.getMessage(id)).textPlain).toContain("Hello");
    });

    it("archives only the inbox part of a thread", async () => {
      await append("INBOX", { id: "a" });
      await append("Sent", { id: "b", references: ["a"], from: email });
      await sync();
      const [row] = await rows();

      await provider.archiveThread(row.threadId);

      expect(await server("Archive")).toEqual(["<a@example.org>"]);
      expect(await server("Sent")).toEqual(["<b@example.org>"]);
    });

    it("restores the user's own trashed mail to Sent", async () => {
      await append("INBOX", { id: "a" });
      await append("Sent", { id: "b", references: ["a"], from: email });
      await sync();
      const [row] = await rows();
      await provider.trashThread(row.threadId);
      expect(await server("Trash")).toHaveLength(2);

      await provider.untrashThread(row.threadId);

      expect(await server("INBOX")).toEqual(["<a@example.org>"]);
      expect(await server("Sent")).toEqual(["<b@example.org>"]);
    });

    it("neither duplicates nor drops mail when a sync runs during moves", async () => {
      for (let i = 0; i < 12; i++) await append("INBOX", { id: `m${i}` });
      await sync();
      const before = (await rows()).map((row) => row.id).sort();

      await Promise.all([
        ...before.map((id, i) =>
          i % 2 ? provider.archiveMessage(id) : provider.trashMessages([id]),
        ),
        sync(),
        sync(),
      ]);
      await sync();

      const after = await rows();
      expect(after.map((row) => row.id).sort()).toEqual(before);
      expect(after.every((row) => row.uid && !row.deletedAt)).toBe(true);
      expect(await server("Archive")).toHaveLength(6);
      expect(await server("Trash")).toHaveLength(6);
      expect(await server("INBOX")).toEqual([]);
    });

    it("keeps a deleted folder's mail in Trash", async () => {
      const folderId =
        await provider.getOrCreateFolderIdByName("Work/Invoices");
      expect(await provider.findFolderIdByPath("work/invoices")).toBe(folderId);
      await append("INBOX", { id: "a" });
      await sync();
      const { id, threadId } = await only();
      await provider.moveThreadToFolder(threadId, email, folderId);
      expect(await server("Work/Invoices")).toEqual(["<a@example.org>"]);

      await provider.deleteFolder(folderId);

      expect(await server("Trash")).toEqual(["<a@example.org>"]);
      await sync();
      expect((await only()).id).toBe(id);
    });

    it("keeps unindexed mail when deleting a folder", async () => {
      const folderId = await provider.getOrCreateFolderIdByName("Work");
      await append("Work", { id: "late" });

      await provider.deleteFolder(folderId);

      expect(await server("Trash")).toEqual(["<late@example.org>"]);
    });

    it("does not delete a folder it could not confirm is empty", async () => {
      const folderId = await provider.getOrCreateFolderIdByName("Work");
      await append("Work", { id: "a" });
      const search = vi
        .spyOn(ImapFlow.prototype, "search")
        .mockResolvedValue(false);
      try {
        await expect(provider.deleteFolder(folderId)).rejects.toThrow();
      } finally {
        search.mockRestore();
      }
      expect(await server("Work")).toEqual(["<a@example.org>"]);
    });

    it("keeps mail in place when its folder is renamed", async () => {
      const folderId = await provider.getOrCreateFolderIdByName("Work");
      const childId = await provider.getOrCreateFolderIdByName("Work/Invoices");
      await append("Work/Invoices", { id: "a" });
      await sync();
      const { id } = await only();

      await provider.renameFolder(folderId, "Jobs");
      await sync();

      expect(await only()).toMatchObject({ id, folderId: childId });
      const [jobs] = (await provider.getFolders()).filter(
        (folder) => folder.displayName === "Jobs",
      );
      expect(jobs.childFolders.map((folder) => folder.id)).toEqual([childId]);
    });
  });

  it("limits a confirmed bulk action to every filter that was shown", async () => {
    await append("INBOX", { id: "a", from: "shop@example.org" });
    await append("INBOX", { id: "b", from: "friend@example.org" });
    await sync();

    const { messages } = await searchBulkInboxActionPage({
      emailProvider: provider,
      provider: "imap",
      search: { query: "", fromEmail: "shop@example.org", folderName: "INBOX" },
      pageSize: 10,
    });

    expect(messages.map((message) => message.headers["message-id"])).toEqual([
      "<a@example.org>",
    ]);
  });

  it("counts conversations for system labels without storing them", async () => {
    await append("INBOX", { id: "a" });
    await append("INBOX", { id: "b", references: ["a"] });
    await sync();
    const [row] = await rows();

    await provider.labelMessage({
      messageId: row.id,
      labelId: "INBOX",
      labelName: "Inbox",
    });

    expect(await provider.getLabelById("INBOX")).toMatchObject({
      threadsTotal: 1,
    });
    expect(await provider.getLabels()).toEqual([]);
  });

  it("does not mistake a wildcard in a sender's address for another", async () => {
    await append("INBOX", { id: "a", from: "a_b@example.org" });
    await append("INBOX", { id: "b", from: "aXb@example.org" });
    await sync();

    await provider.bulkTrashFromSenders(["a_b@example.org"]);

    expect(await server("Trash")).toEqual(["<a@example.org>"]);
    expect(await server("INBOX")).toEqual(["<b@example.org>"]);
    await provider.createLabel("aXb");
    expect(await provider.getLabelByName("a_b")).toBeNull();
  });

  it("limits how much of a long conversation is loaded at once", async () => {
    await append("INBOX", { id: "root" });
    for (let i = 0; i < 4; i++) {
      await append("INBOX", { id: `r${i}`, references: ["root"] });
    }
    await sync();
    const all = await rows();
    // Together larger than what one request may hold.
    for (const [index, { id }] of all.entries()) {
      await prisma.imapMessage.update({
        where: { id },
        data: {
          size: 10 * 1024 * 1024,
          internalDate: new Date(Date.UTC(2026, 0, 1 + index)),
        },
      });
    }

    const thread = await provider.getThread(all[0].threadId);

    expect(thread.messages).toHaveLength(5);
    const loaded = thread.messages.map((message) => !!message.textPlain);
    expect(loaded).toEqual([false, false, false, true, true]);
    expect(thread.messages[0].snippet).toBe("Hello");
    expect(
      (await provider.getMessage(thread.messages[0].id)).textPlain,
    ).toContain("Hello");
  });

  it("sets and clears the read and starred flags on the server", async () => {
    await append("INBOX", { id: "a" });
    await sync();
    const { id } = await only();

    await provider.markMessagesReadState([id], true);
    await provider.starMessage(id);
    expect(await flags("INBOX")).toEqual(["\\Flagged", "\\Seen"]);
    expect((await provider.getMessage(id)).labelIds).toEqual([
      "INBOX",
      "STARRED",
    ]);

    await provider.markMessagesReadState([id], false);
    await provider.markMessagesStarredState([id], false);
    expect(await flags("INBOX")).toEqual([]);
  });

  it("does not mark mail read by opening it", async () => {
    await append("INBOX", { id: "a" });
    await sync();
    await provider.getMessage((await only()).id);
    expect(await flags("INBOX")).toEqual([]);
  });

  describe("drafts and sending", () => {
    it("edits and sends a draft without duplicating it or leaking Bcc", async () => {
      const { id } = await provider.createDraft({
        to: "to@example.org",
        bcc: "secret@example.org",
        subject: "Första",
        messageHtml: "<p>One</p>",
      });
      await provider.updateDraft(id, {
        messageHtml: "<p>Two å</p>",
        subject: "Andra",
      });
      const file = {
        id: "x",
        filename: "räkning.txt",
        mimeType: "text/plain",
        disposition: "attachment" as const,
        size: 5,
        content: Buffer.from("bytes"),
      };
      const added = await provider.addDraftAttachment(id, file);
      const second = await provider.addDraftAttachment(id, {
        ...file,
        filename: "gone.txt",
      });
      const left = await provider.removeDraftAttachment(
        id,
        second.attachmentId,
      );
      expect(left.attachments.map((part) => part.id)).toEqual([
        added.attachmentId,
      ]);

      await sync();
      expect((await only()).id).toBe(id);
      expect(await server("Drafts")).toHaveLength(1);
      const draft = await provider.getDraft(id);
      expect(draft).toMatchObject({ subject: "Andra" });
      expect(draft?.headers.bcc).toBe("secret@example.org");
      expect(draft?.textHtml).toContain("Two å");

      const sent = await provider.sendDraft(id);

      const delivered = await mailpitMessage("to@example.org", "Andra");
      expect(delivered.source).not.toMatch(/secret@example\.org/i);
      expect(delivered.recipients).toContain("secret@example.org");
      expect(delivered.attachments).toEqual(["räkning.txt"]);
      expect(await server("Drafts")).toEqual([]);
      expect(await server("Sent")).toHaveLength(1);
      await sync();
      expect((await only()).id).toBe(sent.messageId);
      expect(await provider.getDraft(id)).toBeNull();
      const copy = await provider.getMessage(sent.messageId);
      expect(copy.headers.bcc).toBe("secret@example.org");
    });

    it("keeps an inline image working through a draft edit", async () => {
      const { id } = await provider.createDraft({
        to: "to@example.org",
        subject: "Image",
        messageHtml: '<p>Hi</p><img src="cid:logo@x">',
      });
      await provider.addDraftAttachment(id, {
        id: "x",
        filename: "logo.png",
        mimeType: "image/png",
        disposition: "inline",
        contentId: "logo@x",
        size: PNG.length,
        content: PNG,
      });
      await provider.updateDraft(id, { subject: "Edited" });

      const draft = await provider.getDraft(id);
      expect(draft?.textHtml).toContain("cid:logo@x");
      expect(draft?.inline).toHaveLength(1);
      expect(draft?.inline[0].headers["content-id"]).toContain("logo@x");
      const data = await provider.getAttachment(
        id,
        draft?.inline[0].attachmentId ?? "",
      );
      expect(Buffer.from(data.data, "base64")).toEqual(PNG);
    });

    it("keeps a draft's thread when it is edited", async () => {
      await append("INBOX", { id: "a" });
      await sync();
      const { id: sourceId, threadId } = await only();
      const { id } = await provider.createDraft({
        to: "anna@example.org",
        subject: "Re: a",
        messageHtml: "<p>Hi</p>",
        replyToMessageId: sourceId,
      });
      await provider.updateDraft(id, { messageHtml: "<p>Hi again</p>" });

      const sent = await provider.sendDraft(id);

      expect(sent.threadId).toBe(threadId);
      const copy = await provider.getMessage(sent.messageId);
      expect(copy.headers["in-reply-to"]).toBe("<a@example.org>");
    });

    it("keeps the draft when sending it fails", async () => {
      const { id } = await provider.createDraft({
        to: "to@example.org",
        subject: "Unsent",
        messageHtml: "<p>Hi</p>",
      });
      await expect(
        createProvider({ smtpPort: 1 }).sendDraft(id),
      ).rejects.toThrow();
      expect(await provider.getDraft(id)).toMatchObject({ subject: "Unsent" });
      expect(await server("Sent")).toEqual([]);
    });

    it("sends a draft once when two requests send it together", async () => {
      const { id } = await provider.createDraft({
        to: "anna@example.org",
        subject: `once ${email}`,
        messageHtml: "<p>Hi</p>",
      });

      const results = await Promise.allSettled([
        provider.sendDraft(id),
        provider.sendDraft(id),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      expect(await mailpitCount(`once ${email}`)).toBe(1);
      expect(await server("Sent")).toHaveLength(1);
      expect(await server("Drafts")).toEqual([]);
    });

    it("reports a sent draft as sent even if it cannot be removed", async () => {
      const { id } = await provider.createDraft({
        to: "anna@example.org",
        subject: `stuck ${email}`,
        messageHtml: "<p>Hi</p>",
      });
      const remove = vi
        .spyOn(ImapMailboxClient.prototype, "remove")
        .mockRejectedValue(new Error("connection lost"));
      try {
        expect((await provider.sendDraft(id)).messageId).toBeTruthy();
      } finally {
        remove.mockRestore();
      }

      await expect(provider.sendDraft(id)).rejects.toThrow("already sent");
      expect(await mailpitCount(`stuck ${email}`)).toBe(1);
    });

    it("does not send again when the server never confirmed the mail", async () => {
      const smtp = await startUnreliableSmtp();
      try {
        const unreliable = createProvider({ smtpPort: smtp.port });
        const { id } = await provider.createDraft({
          to: "anna@example.org",
          subject: "Hi",
          messageHtml: "<p>Hi</p>",
        });

        await expect(unreliable.sendDraft(id)).rejects.toThrow(
          "did not confirm",
        );
        await expect(unreliable.sendDraft(id)).rejects.toThrow("already sent");

        expect(smtp.received()).toBe(1);
        expect(await server("Drafts")).toHaveLength(1);
      } finally {
        smtp.close();
      }
    });

    it("keeps both changes when a draft is edited twice at once", async () => {
      const { id } = await provider.createDraft({
        to: "anna@example.org",
        subject: "One",
        messageHtml: "<p>One</p>",
      });

      await Promise.all([
        provider.updateDraft(id, { subject: "Two" }),
        provider.updateDraft(id, { cc: "bo@example.org" }),
      ]);

      expect(await provider.getDraft(id)).toMatchObject({
        subject: "Two",
        headers: { cc: "bo@example.org" },
      });
      expect(await server("Drafts")).toHaveLength(1);
      await sync();
      expect((await only()).id).toBe(id);
    });

    it("does not bring back a sent draft with a late edit", async () => {
      const { id } = await provider.createDraft({
        to: "anna@example.org",
        subject: "Hi",
        messageHtml: "<p>Hi</p>",
      });
      await provider.sendDraft(id);

      await expect(
        provider.updateDraft(id, { subject: "Late" }),
      ).rejects.toBeInstanceOf(DraftNotFoundError);
      expect(await server("Drafts")).toEqual([]);
    });

    it("refuses to delete a draft that changed since it was read", async () => {
      const { id } = await provider.createDraft({
        to: "to@example.org",
        subject: "Draft",
        messageHtml: "<p>Hi</p>",
      });
      const version = (await provider.getDraft(id))?.draftVersion;
      await provider.updateDraft(id, { subject: "Changed" });

      expect(await provider.deleteDraft(id, version)).toBe(false);
      expect(await server("Drafts")).toHaveLength(1);
      expect(await provider.deleteDraft(id)).toBe(true);
      expect(await server("Drafts")).toEqual([]);
    });

    it("threads a reply with the message it answers", async () => {
      await append("INBOX", { id: "root" });
      await append("INBOX", { id: "a", references: ["root"] });
      await sync();
      const row = (await rows()).find((r) => r.subject === "a");
      const original = await provider.getMessage(row?.id ?? "");

      const { messageId } = await provider.replyToEmail(original, "Tack!");

      const sent = await provider.getMessage(messageId);
      expect(sent.threadId).toBe(original.threadId);
      expect(sent.headers.references).toBe(
        "<root@example.org> <a@example.org>",
      );
      expect(sent.headers.to).toContain("anna@example.org");
      expect(sent.subject).toBe("Re: a");
      expect(
        (await provider.getThread(original.threadId)).messages,
      ).toHaveLength(3);
    });

    it("drafts an AI reply to everyone but the user", async () => {
      await append("INBOX", { id: "a", to: `${email}, bo@example.org` });
      await sync();
      const original = await provider.getMessage((await only()).id);

      const { draftId } = await provider.draftEmail(
        original,
        { content: "Tack!" },
        email,
      );

      const draft = await provider.getDraft(draftId);
      expect(draft?.threadId).toBe(original.threadId);
      expect(draft?.headers.to).toContain("anna@example.org");
      expect(draft?.headers.cc).toBe("bo@example.org");
      expect(draft?.textPlain).toContain("Tack!");
    });

    it("carries attachments along when forwarding", async () => {
      const { id } = await provider.createDraft({
        to: email,
        subject: "With file",
        messageHtml: "<p>See file</p>",
      });
      await provider.addDraftAttachment(id, {
        id: "x",
        filename: "report.pdf",
        mimeType: "application/pdf",
        disposition: "attachment",
        size: 4,
        content: Buffer.from("%PDF"),
      });
      const message = await provider.getDraft(id);
      if (!message) throw new Error("missing draft");
      const to = `${crypto.randomUUID()}@example.org`;

      await provider.forwardEmail(message, { to, content: "FYI" });

      const delivered = await mailpitMessage(to, "Fwd: With file");
      expect(delivered.attachments).toEqual(["report.pdf"]);
    });

    it("threads a send made from a saved draft like the draft itself", async () => {
      await append("INBOX", { id: "a" });
      await sync();
      const source = await only();
      const draft = await provider.createDraft({
        to: "anna@example.org",
        subject: "Re: a",
        messageHtml: "<p>Saved</p>",
        replyToMessageId: source.id,
      });

      const sent = await provider.sendEmailWithHtml({
        to: `${crypto.randomUUID()}@example.org`,
        subject: "Re: a",
        messageHtml: "<p>Final</p>",
        replyToEmail: { threadId: source.threadId, messageId: draft.id },
      });

      const copy = await provider.getMessage(sent.messageId);
      expect(copy.headers["in-reply-to"]).toBe("<a@example.org>");
      expect(copy.headers.references).toBe("<a@example.org>");
    });

    it("drafts a forward with the original's files", async () => {
      const original = await provider.createDraft({
        to: email,
        subject: "File",
        messageHtml: "<p>x</p>",
      });
      await provider.addDraftAttachment(original.id, {
        id: "x",
        filename: "report.pdf",
        mimeType: "application/pdf",
        disposition: "attachment",
        size: 4,
        content: Buffer.from("%PDF"),
      });
      const forward = await provider.createDraft({
        to: "to@example.org",
        subject: "Fwd: File",
        messageHtml: "<p>FYI</p>",
        forwardedMessageId: original.id,
      });
      const files = await provider.getDraftAttachments(forward.id);
      expect(files?.attachments.map((file) => file.filename)).toEqual([
        "report.pdf",
      ]);
    });

    it("sends a composed reply once and removes its draft", async () => {
      await append("INBOX", { id: "a" });
      await sync();
      const original = await provider.getMessage((await only()).id);
      const draft = await provider.createDraft({
        to: "anna@example.org",
        subject: "Re: a",
        messageHtml: "<p>Saved</p>",
        replyToMessageId: original.id,
      });
      const to = `${crypto.randomUUID()}@example.org`;

      const sent = await provider.sendEmailWithHtml({
        to,
        subject: "Re: a",
        messageHtml: "<p>Final</p>",
        replyToEmail: {
          threadId: original.threadId,
          messageId: draft.id,
          headerMessageId: original.headers["message-id"],
        },
      });

      expect(sent.threadId).toBe(original.threadId);
      expect(await server("Drafts")).toEqual([]);
      expect(await server("Sent")).toHaveLength(1);
      expect((await mailpitMessage(to, "Re: a")).source).toContain("Final");
    });
  });

  describe("finding mail", () => {
    it("matches whole addresses in every header form", async () => {
      await append("INBOX", { id: "bare", from: "bo@corp.org" });
      await append("INBOX", { id: "named", from: "Bo <bo@corp.org>" });
      await append("INBOX", { id: "longer", from: "Jumbo <jumbo@corp.org>" });
      await append("INBOX", { id: "lookalike", from: "x@notcorp.org" });
      await append("INBOX", { id: "suffix", from: "bo@corp.org.evil.net" });
      await append("INBOX", {
        id: "many",
        to: "a@x.org, Bo <bo@corp.org>, c@x.org",
      });
      await append("INBOX", { id: "bare-many", to: "a@x.org, bo@corp.org" });
      await append("INBOX", { id: "bare-first", to: "bo@corp.org, a@x.org" });
      await sync();
      const from = async (fromEmail: string) =>
        subjects(await provider.getThreadsWithQuery({ query: { fromEmail } }));
      const to = async (toEmail: string) =>
        subjects(await provider.getThreadsWithQuery({ query: { toEmail } }));

      expect(await from("bo@corp.org")).toEqual(["bare", "named"]);
      expect(await from("BO@corp.org")).toEqual(["bare", "named"]);
      expect(await from("@corp.org")).toEqual(["bare", "longer", "named"]);
      expect(await to("bo@corp.org")).toEqual([
        "bare-first",
        "bare-many",
        "many",
      ]);
      expect(await to("@corp.org")).toEqual([
        "bare-first",
        "bare-many",
        "many",
      ]);
    });

    it("treats wildcards in a search as plain text", async () => {
      await append("INBOX", { id: "a", subject: "50% off", body: "x" });
      await append("INBOX", { id: "b", subject: "500 off", body: "x" });
      await append("INBOX", { id: "c", subject: "a_b", body: "x" });
      await append("INBOX", { id: "d", subject: "axb", body: "x" });
      await append("INBOX", { id: "e", subject: "back\\slash", body: "x" });
      await sync();
      expect(await search("50%")).toEqual(["50% off"]);
      expect(await search("a_b")).toEqual(["a_b"]);
      expect(await search("k\\s")).toEqual(["back\\slash"]);
    });

    it("understands search operators and leaves out trash and spam", async () => {
      await append("INBOX", { id: "one", flags: ["\\Seen"] });
      await append("INBOX", { id: "two", from: "Bo <bo@corp.org>" });
      await append("Trash", { id: "three" });
      await append("Junk", { id: "four" });
      await sync();
      expect(await search("is:unread")).toEqual(["two"]);
      expect(await search("from:bo")).toEqual(["two"]);
      expect(await search("-from:bo")).toEqual(["one"]);
      expect(await search("subject:one hello")).toEqual(["one"]);
      expect(await search("in:trash", { includeSpamTrash: true })).toEqual([
        "three",
      ]);
      expect(await search("", { folder: "spam" })).toEqual(["four"]);
      expect(await search("label:nope")).toEqual([]);
    });

    it("pages without gaps or repeats when many dates are equal", async () => {
      for (let i = 0; i < 11; i++) await append("INBOX", { id: `p${i}` });
      await sync();
      const messages: string[] = [];
      const threads: string[] = [];
      let pageToken: string | undefined;
      do {
        const page = await provider.getMessagesWithPagination({
          maxResults: 3,
          pageToken,
        });
        messages.push(...page.messages.map((message) => message.id));
        pageToken = page.nextPageToken;
      } while (pageToken);
      do {
        const page = await provider.getThreadsWithQuery({
          maxResults: 4,
          pageToken,
          messageFormat: "metadata",
        });
        threads.push(...page.threads.map((thread) => thread.id));
        pageToken = page.nextPageToken;
      } while (pageToken);
      expect(messages).toHaveLength(11);
      expect(new Set(messages).size).toBe(11);
      expect(threads).toHaveLength(11);
      expect(new Set(threads).size).toBe(11);
    });

    it("recognises earlier contact by address or company domain", async () => {
      await append("INBOX", { id: "old", from: "Bo <bo@corp.org>" });
      await append("INBOX", { id: "public", from: "Al <al@gmail.com>" });
      await sync();
      const known = (from: string) =>
        provider.hasPreviousCommunicationsWithSenderOrDomain({
          from,
          date: new Date(Date.now() + 1000),
          messageId: "other",
        });
      expect(await known("Cy <cy@corp.org>")).toBe(true);
      expect(await known("cy@notcorp.org")).toBe(false);
      expect(await known("bob@gmail.com")).toBe(false);
      expect(await known("al@gmail.com")).toBe(true);
    });
  });

  it("applies, searches, and removes labels, recreating a deleted one", async () => {
    await append("INBOX", { id: "a" });
    await sync();
    const { id, threadId } = await only();
    const label = await provider.createLabel("Kvitton");

    await provider.labelMessage({
      messageId: id,
      labelId: label.id,
      labelName: null,
    });
    await provider.labelMessage({
      messageId: id,
      labelId: label.id,
      labelName: null,
    });
    expect((await provider.getMessage(id)).labelIds).toEqual([
      "INBOX",
      "UNREAD",
      label.id,
    ]);
    expect(await search("label:kvitton")).toEqual(["a"]);

    await provider.removeThreadLabel(threadId, label.id);
    expect((await provider.getMessage(id)).labelIds).not.toContain(label.id);

    await provider.deleteLabel(label.id);
    const result = await provider.labelMessage({
      messageId: id,
      labelId: label.id,
      labelName: "Kvitton",
    });
    expect(result.usedFallback).toBe(true);
    expect((await provider.getMessage(id)).labelIds).toContain(
      result.actualLabelId,
    );
  });

  it("keeps labels that are applied at the same moment", async () => {
    await append("INBOX", { id: "a" });
    await sync();
    const { id } = await only();
    const labels = await Promise.all(
      ["A", "B", "C", "D"].map((name) => provider.createLabel(name)),
    );
    await Promise.all(
      labels.map((label) =>
        provider.labelMessage({
          messageId: id,
          labelId: label.id,
          labelName: null,
        }),
      ),
    );
    expect((await only()).labelIds.sort()).toEqual(
      labels.map((label) => label.id).sort(),
    );
  });

  it("keeps ids when the server renumbers a folder", async () => {
    await append("INBOX", { id: "a" });
    await append("INBOX", { id: "b" });
    await sync();
    const before = (await rows()).map((row) => row.id).sort();
    await prisma.imapFolder.updateMany({
      where: { mailboxId: email, path: "INBOX" },
      data: { uidValidity: 1 },
    });
    await sync();
    const after = await rows();
    expect(after.map((row) => row.id).sort()).toEqual(before);
    expect(after.every((row) => row.uid !== null)).toBe(true);
  });

  it("reports every change after a cursor exactly once", async () => {
    await append("INBOX", { id: "old" });
    await sync();
    const old = await only();
    const start = await provider.getMailboxSyncPage({ limit: 10 });
    expect(start).toMatchObject({ upsertedMessages: [], hasMore: false });

    for (let i = 0; i < 5; i++) await append("INBOX", { id: `n${i}` });
    await inFolder("INBOX", () => client.messageDelete("1"));
    await sync();

    const upserted: string[] = [];
    const deleted: string[] = [];
    let cursor = start.cursor;
    let hasMore = true;
    while (hasMore) {
      const page = await provider.getMailboxSyncPage({ cursor, limit: 2 });
      upserted.push(...page.upsertedMessages.map((m) => m.subject));
      deleted.push(...page.deletedMessageIds);
      cursor = page.cursor;
      hasMore = page.hasMore;
    }
    expect(upserted.sort()).toEqual(["n0", "n1", "n2", "n3", "n4"]);
    expect(deleted).toEqual([old.id]);

    await prisma.imapMailbox.update({
      where: { emailAccountId: email },
      data: { revision: 0 },
    });
    const reset = await provider.getMailboxSyncPage({ cursor, limit: 2 });
    expect(reset.reset).toBe(true);
  });

  it("reports a wrong password and a missing message recognisably", async () => {
    await expect(
      connectImap({ ...settings, password: "wrong" }),
    ).rejects.toBeInstanceOf(ImapAuthenticationError);

    const error = await provider.getMessage("missing").catch((e: unknown) => e);
    expect(isOutlookItemNotFoundError(error)).toBe(true);
  });

  it("does not show one mailbox's mail to another", async () => {
    await append("INBOX", { id: "a" });
    await sync();
    const { id } = await only();
    const other = new ImapProvider({
      emailAccountId: "someone-else",
      email: "else@example.com",
      accessToken: "token",
      settings: {
        imap: settings,
        smtp: { host: "127.0.0.1", port: smtpPort, username: "", password: "" },
      },
      logger,
    });
    await expect(other.getMessage(id)).rejects.toThrow();
    expect(await other.getMessagesBatch([id])).toEqual([]);
  });

  function createProvider(options?: { smtpPort: number }) {
    return new ImapProvider({
      emailAccountId: email,
      email,
      accessToken: "token",
      settings: {
        imap: settings,
        smtp: {
          host: "127.0.0.1",
          port: options?.smtpPort ?? smtpPort,
          username: email,
          password: "testpass",
          allowInsecure: true,
        },
      },
      logger,
    });
  }

  function sync() {
    return syncImapMailbox({ mailboxId: email, settings, logger });
  }

  function rows() {
    return prisma.imapMessage.findMany({
      where: { mailboxId: email, deletedAt: null },
      orderBy: { createdAt: "asc" },
    });
  }

  async function only() {
    const found = await rows();
    expect(found).toHaveLength(1);
    return found[0];
  }

  async function search(
    query: string,
    options?: { includeSpamTrash?: boolean; folder?: "spam" | "trash" },
  ) {
    const { messages } = await provider.searchMessages({ query, ...options });
    return messages.map((message) => message.subject).sort();
  }

  function subjects(page: { threads: { messages: { subject: string }[] }[] }) {
    return page.threads.map((thread) => thread.messages[0].subject).sort();
  }

  // The test's own connection must reopen the folder to see others' changes.
  async function fetchAll(path: string) {
    const fresh = await connectImap(settings);
    try {
      const lock = await fresh.getMailboxLock(path, { readOnly: true });
      try {
        const status = fresh.mailbox;
        if (status === false || status.exists === 0) return [];
        return await fresh.fetchAll("1:*", { envelope: true, flags: true });
      } finally {
        lock.release();
      }
    } finally {
      await fresh.logout();
    }
  }

  async function server(path: string) {
    return (await fetchAll(path)).map((m) => m.envelope?.messageId).sort();
  }

  async function flags(path: string) {
    const [message] = await fetchAll(path);
    return [...(message.flags ?? [])].filter((f) => f !== "\\Recent").sort();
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
      from?: string;
      to?: string;
      body?: string;
      references?: string[];
      flags?: string[];
    },
  ) {
    const references = message.references?.map((id) => `<${id}@example.org>`);
    const source = [
      `Message-ID: <${message.id}@example.org>`,
      `From: ${message.from ?? "Anna <anna@example.org>"}`,
      `To: ${message.to ?? email}`,
      `Subject: ${message.subject ?? message.id}`,
      "Date: Mon, 28 Dec 2026 08:00:00 +0100",
      ...(references
        ? [
            `References: ${references.join(" ")}`,
            `In-Reply-To: ${references.at(-1)}`,
          ]
        : []),
      "Content-Type: text/plain; charset=utf-8",
      "",
      message.body ?? "Hello",
    ].join("\r\n");
    return client.append(path, source, message.flags);
  }
});

async function mailpitCount(subject: string) {
  const query = encodeURIComponent(`subject:"${subject}"`);
  const list = await fetch(`${mailpitUrl}/api/v1/search?query=${query}`);
  const { messages } = (await list.json()) as { messages: unknown[] };
  return messages.length;
}

/** Takes the whole message and then drops the connection without an answer. */
async function startUnreliableSmtp() {
  let received = 0;
  const smtp = createServer((socket) => {
    let isData = false;
    let data = "";
    socket.on("error", () => undefined);
    socket.write("220 test\r\n");
    socket.on("data", (chunk) => {
      if (isData) {
        data += chunk.toString("latin1");
        if (data.endsWith("\r\n.\r\n")) {
          received++;
          socket.destroy();
        }
        return;
      }
      for (const line of chunk.toString().split("\r\n").filter(Boolean)) {
        isData = line.toUpperCase() === "DATA";
        socket.write(isData ? "354 go ahead\r\n" : "250 ok\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => smtp.listen(0, "127.0.0.1", resolve));
  return {
    port: (smtp.address() as AddressInfo).port,
    received: () => received,
    close: () => smtp.close(),
  };
}

async function mailpitMessage(to: string, subject: string) {
  const query = encodeURIComponent(`to:"${to}" subject:"${subject}"`);
  const list = await fetch(`${mailpitUrl}/api/v1/search?query=${query}`);
  const { messages } = (await list.json()) as { messages: { ID: string }[] };
  const { ID } = messages[0];
  const [detail, raw] = await Promise.all([
    fetch(`${mailpitUrl}/api/v1/message/${ID}`),
    fetch(`${mailpitUrl}/api/v1/message/${ID}/raw`),
  ]);
  const parsed = (await detail.json()) as Record<
    "To" | "Cc" | "Bcc",
    { Address: string }[] | null
  > & { Attachments: { FileName: string }[] };
  const source = await raw.text();
  return {
    // Mailpit puts its own headers, including a Bcc it derives from the
    // envelope, above what the client sent.
    source: source.slice(source.indexOf("\nFrom: ")),
    // Mailpit lists envelope recipients missing from the headers as Bcc.
    recipients: [parsed.To, parsed.Cc, parsed.Bcc].flatMap((list) =>
      (list ?? []).map((entry) => entry.Address),
    ),
    attachments: parsed.Attachments.map((part) => part.FileName),
  };
}
