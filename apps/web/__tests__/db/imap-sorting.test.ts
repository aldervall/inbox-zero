import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionType } from "@/generated/prisma/enums";
import { runActionFunction } from "@/utils/ai/actions";
import prisma from "@/utils/prisma";
import {
  createTestMailbox,
  imapTestsEnabled,
  type TestMailbox,
} from "./imap-test-mailbox";

vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  // Only available while serving a request.
  after: vi.fn(),
}));

describe.skipIf(!imapTestsEnabled)(
  "sorting IMAP mail with the move action",
  { timeout: 20_000 },
  () => {
    let mailbox: TestMailbox;

    beforeEach(async () => {
      mailbox = await createTestMailbox("imap-sorting-db-user");
    });
    afterEach(() => mailbox.close());

    it("creates the folder on first use and moves the mail there", async () => {
      await mailbox.append("INBOX", { id: "a" });
      const { id } = await syncOnly();

      expect(await move({ folderName: "Kvitton" })).toBeUndefined();

      expect(await mailbox.subjectsOn("Kvitton")).toEqual(["a"]);
      expect(await mailbox.subjectsOn("INBOX")).toEqual([]);
      expect((await syncOnly()).id).toBe(id);
    });

    it("finds folders with å, ä and ö again, also in decomposed form", async () => {
      await mailbox.append("INBOX", { id: "a" });
      await syncOnly();
      await move({ folderName: "Räkningar/Från Åsa & Örjan" });
      await mailbox.append("INBOX", { id: "b" });
      await mailbox.sync();

      await move({
        messageSubject: "b",
        folderName: "räkningar/från åsa & örjan".normalize("NFD"),
      });

      const folders = await prisma.imapFolder.findMany({
        where: { mailboxId: mailbox.email, name: { contains: "rjan" } },
      });
      expect(folders).toHaveLength(1);
      expect(await mailbox.subjectsOn(folders[0].path)).toEqual(["a", "b"]);
    });

    it("recovers from an outdated folder id by the folder's name", async () => {
      await mailbox.append("INBOX", { id: "a" });
      await syncOnly();
      await mailbox.provider.getOrCreateFolderIdByName("Kvitton");

      expect(
        await move({ folderId: "outdated", folderName: "Kvitton" }),
      ).toBeUndefined();

      expect(await mailbox.subjectsOn("Kvitton")).toEqual(["a"]);
    });

    it("follows a folder that another program deleted and made again", async () => {
      await mailbox.append("INBOX", { id: "a" });
      await syncOnly();
      const folderId =
        await mailbox.provider.getOrCreateFolderIdByName("Kvitton");
      await mailbox.client.mailboxDelete("Kvitton");
      await mailbox.sync();
      await mailbox.client.mailboxCreate("Kvitton");
      await mailbox.sync();

      await move({ folderId, folderName: "Kvitton" });

      expect(await mailbox.subjectsOn("Kvitton")).toEqual(["a"]);
    });

    it("makes a sorting folder again after another program deleted it", async () => {
      await mailbox.append("INBOX", { id: "a" });
      const { id } = await syncOnly();
      const folderId =
        await mailbox.provider.getOrCreateFolderIdByName("Kvitton");
      await mailbox.client.mailboxDelete("Kvitton");

      expect(await move({ folderId, folderName: "Kvitton" })).toBeUndefined();

      expect(await mailbox.subjectsOn("Kvitton")).toEqual(["a"]);
      expect(await syncOnly()).toMatchObject({ id, deletedAt: null });
    });

    it("leaves the user's replies in Sent and deleted mail in Trash", async () => {
      await mailbox.append("INBOX", { id: "a" });
      await mailbox.append("Sent", {
        id: "reply",
        replyTo: "a",
        from: mailbox.email,
      });
      await mailbox.append("Trash", { id: "deleted", replyTo: "a" });
      await mailbox.sync();

      await move({ messageSubject: "a", folderName: "Kvitton" });

      expect(await mailbox.subjectsOn("Kvitton")).toEqual(["a"]);
      expect(await mailbox.subjectsOn("Sent")).toEqual(["reply"]);
      expect(await mailbox.subjectsOn("Trash")).toEqual(["deleted"]);
    });

    it("skips a conversation that no longer exists", async () => {
      await mailbox.append("INBOX", { id: "a" });
      await syncOnly();
      await prisma.imapMessage.updateMany({
        where: { mailboxId: mailbox.email },
        data: { deletedAt: new Date() },
      });

      expect(await move({ folderName: "Kvitton" })).toEqual({ skipped: true });
    });

    async function syncOnly() {
      await mailbox.sync();
      const rows = await prisma.imapMessage.findMany({
        where: { mailboxId: mailbox.email },
      });
      expect(rows).toHaveLength(1);
      return rows[0];
    }

    async function move({
      messageSubject = "a",
      ...args
    }: {
      messageSubject?: string;
      folderId?: string;
      folderName: string;
    }) {
      const row = await prisma.imapMessage.findFirstOrThrow({
        where: { mailboxId: mailbox.email, subject: messageSubject },
      });
      return runActionFunction({
        client: mailbox.provider,
        email: { id: row.id, threadId: row.threadId },
        action: { type: ActionType.MOVE_FOLDER, ...args },
        emailAccount: { id: mailbox.email, email: mailbox.email },
        executedRule: {},
        logger: mailbox.logger,
      } as unknown as Parameters<typeof runActionFunction>[0]);
    }
  },
);
