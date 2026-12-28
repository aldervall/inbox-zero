import { ImapFlow } from "imapflow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { searchBulkInboxActionPage } from "@/utils/bulk-inbox-action/search";
import type { ProviderMailboxSearch } from "@/utils/email/types";
import { searchBodies } from "@/utils/imap/body-search";
import { searchWhere } from "@/utils/imap/messages";
import {
  createTestMailbox,
  imapTestsEnabled,
  type TestMailbox,
} from "./imap-test-mailbox";

// Longer than the stored preview, so only the server can find what follows.
const filler = "lorem ipsum dolor sit amet ".repeat(20);

describe.skipIf(!imapTestsEnabled)("IMAP search", { timeout: 20_000 }, () => {
  let mailbox: TestMailbox;

  beforeEach(async () => {
    mailbox = await createTestMailbox("imap-search-db-user");
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await mailbox.close();
  });

  describe("in message bodies", () => {
    it("finds words beyond the preview, in any encoding", async () => {
      await mailbox.append("INBOX", { id: "a", body: `${filler} zebra` });
      await mailbox.append("INBOX", {
        id: "b",
        body: `<p>${filler}</p><p>en ZEBRA</p>`,
        html: true,
        encoded: true,
      });
      await mailbox.append("INBOX", { id: "c", body: filler });
      await mailbox.sync();

      expect(await threads("zebra")).toEqual(["a", "b"]);
      expect(await mailScreen("zebra")).toEqual(["a", "b"]);
    });

    it("finds Swedish words and special characters", async () => {
      await mailbox.append("INBOX", {
        id: "a",
        body: `${filler} Smörgåsbord på Åland`,
        encoded: true,
      });
      await mailbox.append("INBOX", {
        id: "b",
        body: `${filler} 100% of "quoted\\path"`,
      });
      await mailbox.sync();

      expect(await threads("smörgåsbord")).toEqual(["a"]);
      expect(await threads('"på åland"')).toEqual(["a"]);
      expect(await threads("quoted\\path")).toEqual(["b"]);
    });

    it("combines with operators, exclusions, and folders", async () => {
      const body = `${filler} zebra giraffe`;
      await mailbox.append("INBOX", { id: "a", body });
      await mailbox.append("INBOX", { id: "b", body, from: "bo@example.org" });
      await mailbox.append("INBOX", { id: "c", body: `${filler} zebra` });
      await mailbox.append("Trash", { id: "d", body });
      await mailbox.sync();

      expect(await threads("zebra giraffe")).toEqual(["a", "b"]);
      expect(await threads("zebra from:bo")).toEqual(["b"]);
      expect(await threads("zebra -from:bo")).toEqual(["a", "c"]);
      expect(await threads("subject:zebra")).toEqual([]);
      expect(await threads("zebra", { folder: "trash" })).toEqual(["d"]);
    });

    it("finds mail that arrived after the previous search", async () => {
      await mailbox.append("INBOX", { id: "a", body: `${filler} zebra` });
      await mailbox.sync();
      expect(await threads("zebra")).toEqual(["a"]);

      await mailbox.append("INBOX", { id: "b", body: `${filler} zebra` });
      await mailbox.sync();

      expect(await threads("zebra")).toEqual(["a", "b"]);
    });

    it("pages without gaps or repeats while results are archived", async () => {
      for (let i = 0; i < 9; i++) {
        await mailbox.append("INBOX", {
          id: `m${i}`,
          body: i % 2 ? "zebra" : `${filler} zebra`,
        });
      }
      await mailbox.sync();

      const seen: string[] = [];
      let pageToken: string | undefined;
      do {
        const page = await mailbox.provider.getThreadsWithQuery({
          query: { type: "inbox", q: "zebra" },
          maxResults: 2,
          pageToken,
        });
        seen.push(...page.threads.map((thread) => thread.messages[0].subject));
        for (const { id } of page.threads) {
          await mailbox.provider.archiveThread(id);
        }
        pageToken = page.nextPageToken;
      } while (pageToken);

      expect(seen).toHaveLength(9);
      expect(new Set(seen).size).toBe(9);
    });

    it("keeps paging through the same matches when the server fails", async () => {
      for (const id of ["a", "b", "c"]) {
        await mailbox.append("INBOX", { id, body: `${filler} zebra` });
      }
      await mailbox.sync();
      const first = await mailbox.provider.searchThreads({
        query: "zebra",
        maxResults: 2,
      });
      vi.spyOn(ImapFlow.prototype, "search").mockResolvedValue(false);

      const second = await mailbox.provider.searchThreads({
        query: "zebra",
        maxResults: 2,
        pageToken: first.nextPageToken,
      });
      expect(second.threads).toHaveLength(1);

      // For example after a restart.
      globalThis.imapBodySearches?.clear();
      await expect(
        mailbox.provider.searchThreads({
          query: "zebra",
          pageToken: first.nextPageToken,
        }),
      ).rejects.toThrow("search again");
    });

    it("falls back to headers and previews when the server fails", async () => {
      await mailbox.append("INBOX", { id: "a", body: "zebra" });
      await mailbox.append("INBOX", { id: "b", body: `${filler} zebra` });
      await mailbox.sync();
      const warn = vi.spyOn(console, "warn");
      const log = vi.spyOn(console, "log");
      vi.spyOn(ImapFlow.prototype, "search").mockResolvedValue(false);

      expect(await threads("zebra")).toEqual(["a"]);

      const logged = JSON.stringify([...warn.mock.calls, ...log.mock.calls]);
      expect(logged).toContain("did not finish searching");
      expect(logged).not.toContain("zebra");
    });

    it("stops at the time limit and leaves the mailbox usable", async () => {
      await mailbox.append("INBOX", { id: "a", body: `${filler} zebra` });
      await mailbox.sync();
      vi.spyOn(ImapFlow.prototype, "search").mockImplementationOnce(
        () => new Promise(() => undefined),
      );
      const started = Date.now();

      const result = await searchBodies({
        mailboxId: mailbox.email,
        settings: {
          host: "127.0.0.1",
          port: Number(process.env.IMAP_TEST_PORT),
          username: mailbox.email,
          password: "testpass",
          allowSelfSignedCertificate: true,
        },
        buildWhere: (matchBody) =>
          searchWhere("zebra", () => undefined, matchBody),
        isLaterPage: false,
        timeLimitMs: 500,
        logger: mailbox.logger,
      });

      expect(result).toMatchObject({ complete: false });
      expect(Date.now() - started).toBeLessThan(3000);
      const [thread] = (
        await mailbox.provider.getThreadsWithQuery({ query: { type: "inbox" } })
      ).threads;
      await mailbox.provider.archiveThread(thread.id);
      expect(await mailbox.subjectsOn("Archive")).toEqual(["a"]);
    });

    it("never widens a bulk action by what only the server can find", async () => {
      await mailbox.append("INBOX", { id: "a", body: "zebra" });
      await mailbox.append("INBOX", { id: "b", body: `${filler} zebra` });
      await mailbox.sync();

      const { messages } = await searchBulkInboxActionPage({
        emailProvider: mailbox.provider,
        provider: "imap",
        search: { query: "zebra" },
        pageSize: 10,
      });
      expect(messages.map((message) => message.subject)).toEqual(["a"]);

      const all = await mailbox.provider.searchMessages({
        query: "zebra",
        searchBodies: true,
      });
      expect(all.messages).toHaveLength(2);
    });
  });

  describe("for contacts", () => {
    it("puts people the user writes to first, then frequent senders", async () => {
      await mailbox.append("INBOX", { id: "1", from: "Eva <eva@example.org>" });
      await mailbox.append("INBOX", { id: "2", from: "Per <per@example.org>" });
      await mailbox.append("INBOX", { id: "3", from: "Per <per@example.org>" });
      await mailbox.append("Sent", {
        id: "4",
        from: mailbox.email,
        to: `"Öberg, Åsa" <Asa@example.org>, ${mailbox.email}`,
        cc: "bo@example.org",
      });
      await mailbox.append("Sent", {
        id: "5",
        from: mailbox.email,
        to: "asa@example.org",
      });
      await mailbox.sync();

      expect(await contacts("")).toEqual([
        "asa@example.org",
        "bo@example.org",
        "per@example.org",
        "eva@example.org",
      ]);
      expect(await mailbox.provider.searchContacts("åsa öberg")).toMatchObject([
        { name: "Öberg, Åsa" },
      ]);
      expect(await contacts("%")).toEqual([]);
      expect(await contacts("_")).toEqual([]);
    });

    it("leaves out mailing lists, spam, and misleading names", async () => {
      await mailbox.append("INBOX", {
        id: "list",
        from: "Shop <news@shop.org>",
        headers: ["List-Unsubscribe: <https://shop.org/u>"],
      });
      await mailbox.append("Junk", { id: "spam", from: "x@spam.org" });
      await mailbox.append("INBOX", {
        id: "fake",
        from: '"boss@example.org" <stranger@other.org>',
      });
      await mailbox.sync();

      expect(await mailbox.provider.searchContacts("")).toEqual([
        { emailAddress: "stranger@other.org", name: undefined },
      ]);
    });
  });

  async function threads(query: string, options?: { folder?: "trash" }) {
    const page = await mailbox.provider.searchThreads({ query, ...options });
    return page.threads.map((thread) => thread.messages[0].subject).sort();
  }

  async function mailScreen(value: string) {
    const { messages } = await mailbox.provider.searchMessages({
      query: "",
      mailboxSearch: {
        mailbox: "all",
        text: { kind: "text", field: "any", value },
      } as ProviderMailboxSearch,
    });
    return messages.map((message) => message.subject).sort();
  }

  async function contacts(query: string) {
    const found = await mailbox.provider.searchContacts(query);
    return found.map((contact) => contact.emailAddress.toLowerCase());
  }
});
