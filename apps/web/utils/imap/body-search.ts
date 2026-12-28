import { createHash } from "node:crypto";
import type { ImapFlow } from "imapflow";
import type { Prisma } from "@/generated/prisma/client";
import { type ImapSettings, withImapConnection } from "@/utils/imap/client";
import type { MatchBody } from "@/utils/imap/messages";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const TIME_LIMIT_MS = 6000;
const MAX_TERMS = 4;
// Newest first. Keeps the id list well below Postgres' parameter limit.
const MAX_MATCHES_PER_TERM = 5000;
// Up to here the server only has to read the mail that can match at all.
const MAX_CANDIDATE_UIDS = 1000;
const KEEP_MS = 15 * 60_000;
const MAX_KEPT_SEARCHES = 200;
const FOLDER_ORDER = ["INBOX", "ARCHIVE", "SENT", null, "DRAFT"];

type Where = Prisma.ImapMessageWhereInput;
type Folder = {
  id: string;
  path: string;
  uidValidity: bigint;
  uids?: number[];
};

type BodyMatches = {
  /** Message ids per search term. */
  matches: Map<string, string[]>;
  /** False when the server was too slow or failed before the end. */
  complete: boolean;
};

type KeptSearch = BodyMatches & { revision: bigint; expiresAt: number };

declare global {
  var imapBodySearches: Map<string, KeptSearch> | undefined;
}

globalThis.imapBodySearches ??= new Map();
const kept = globalThis.imapBodySearches;

/**
 * Finds the messages whose body holds the words of a search, by asking the
 * mail server: bodies are not stored here. `buildWhere` describes the search.
 * The words found this way only ever add results. Excluded words are left to
 * the index, so a slow server can never let through more than it should.
 *
 * A result is kept while someone pages through it, so that every page works on
 * the same matches. Returns null if a later page can no longer get those.
 */
export async function searchBodies({
  mailboxId,
  settings,
  buildWhere,
  isLaterPage,
  timeLimitMs = TIME_LIMIT_MS,
  logger,
}: {
  mailboxId: string;
  settings: ImapSettings;
  buildWhere: (matchBody: MatchBody) => Where;
  isLaterPage: boolean;
  timeLimitMs?: number;
  logger: Logger;
}): Promise<BodyMatches | null> {
  const found = new Set<string>();
  const candidates: Where = {
    AND: [
      { mailboxId, deletedAt: null, uid: { not: null } },
      buildWhere((term) => {
        found.add(term);
        return "anything";
      }),
    ],
  };
  const terms = [...found].filter(isSearchable).slice(0, MAX_TERMS);
  if (!terms.length) return { matches: new Map(), complete: true };

  const key = createHash("sha256")
    .update(JSON.stringify([mailboxId, candidates, terms]))
    .digest("hex");
  const mailbox = await prisma.imapMailbox.findUnique({
    where: { emailAccountId: mailboxId },
    select: { revision: true },
  });
  if (!mailbox) return { matches: new Map(), complete: true };
  const { revision } = mailbox;
  const previous = kept.get(key);
  const isUsable =
    previous &&
    previous.expiresAt > Date.now() &&
    (isLaterPage || (previous.complete && previous.revision === revision));
  if (isUsable) {
    keep(key, { ...previous, expiresAt: Date.now() + KEEP_MS });
    return previous;
  }

  const result = await searchServer({
    mailboxId,
    settings,
    folders: await getFolders(candidates),
    terms,
    timeLimitMs,
    logger,
  });
  if (isLaterPage && !result.complete) return null;
  keep(key, { ...result, revision, expiresAt: Date.now() + KEEP_MS });
  return result;
}

async function searchServer({
  mailboxId,
  settings,
  folders,
  terms,
  timeLimitMs,
  logger,
}: {
  mailboxId: string;
  settings: ImapSettings;
  folders: Folder[];
  terms: string[];
  timeLimitMs: number;
  logger: Logger;
}): Promise<BodyMatches> {
  const matches = new Map<string, string[]>();
  if (!folders.length) return { matches, complete: true };

  let expired = false;
  let active: ImapFlow | undefined;
  let searched = 0;
  // A connection of its own: a long search must not hold up moves and reading.
  const run = withImapConnection(
    `body-search:${mailboxId}`,
    settings,
    async (client) => {
      if (expired) return;
      active = client;
      for (const folder of folders) {
        for (const term of terms) {
          const uids = await searchFolder(client, folder, term);
          if (expired) return;
          if (!uids?.length) continue;
          const ids = await getMessageIds(folder.id, uids);
          if (expired) return;
          const all = [...(matches.get(term) ?? []), ...ids];
          matches.set(term, all.slice(0, MAX_MATCHES_PER_TERM));
        }
        searched++;
      }
    },
  );

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeLimitMs);
  });
  const outcome = await Promise.race([
    run.then(
      () => "complete" as const,
      (error) => ({ code: getErrorCode(error) }),
    ),
    timeout,
  ]);
  clearTimeout(timer);
  if (outcome === "complete") return { matches, complete: true };

  expired = true;
  // IMAP cannot cancel a command, so end the connection it runs on.
  active?.close();
  // Never the search itself: it can hold private words.
  logger.warn("Mail server did not finish searching message text", {
    reason: outcome === "timeout" ? outcome : outcome.code,
    searchedFolders: searched,
    folders: folders.length,
  });
  return { matches: new Map(matches), complete: false };
}

async function searchFolder(client: ImapFlow, folder: Folder, term: string) {
  const isOpen = client.mailbox && client.mailbox.path === folder.path;
  const lock = await client.getMailboxLock(folder.path, { readOnly: true });
  try {
    // An open folder does not show what was delivered since.
    if (isOpen) await client.noop();
    if (
      !client.mailbox ||
      client.mailbox.uidValidity !== folder.uidValidity ||
      !client.mailbox.exists
    ) {
      return null;
    }
    const uids = await client.search(
      { body: term, ...(folder.uids && { uid: folder.uids.join(",") }) },
      { uid: true },
    );
    if (!uids) throw new Error("The mail server refused the search");
    return uids;
  } finally {
    lock.release();
  }
}

/** The folders holding mail that meets every other condition of the search. */
async function getFolders(candidates: Where): Promise<Folder[]> {
  const groups = await prisma.imapMessage.groupBy({
    by: ["folderId"],
    where: candidates,
    _count: true,
  });
  const counts = new Map(
    groups.map((group) => [group.folderId, group._count] as const),
  );
  const rows = await prisma.imapFolder.findMany({
    where: { id: { in: groups.flatMap(({ folderId }) => folderId ?? []) } },
    select: { id: true, path: true, uidValidity: true, role: true },
    orderBy: { path: "asc" },
  });
  const folders = await Promise.all(
    rows.map(async (row) => {
      if ((counts.get(row.id) ?? 0) > MAX_CANDIDATE_UIDS) return row;
      const messages = await prisma.imapMessage.findMany({
        where: { AND: [candidates, { folderId: row.id }] },
        select: { uid: true },
      });
      const uids = messages.map(({ uid }) => Number(uid)).sort((a, b) => a - b);
      return { ...row, uids };
    }),
  );
  return folders.sort((a, b) => folderRank(a.role) - folderRank(b.role));
}

async function getMessageIds(folderId: string, uids: number[]) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "ImapMessage"
    WHERE "folderId" = ${folderId} AND "uid" = ANY(${uids}::bigint[])
    ORDER BY "internalDate" DESC
    LIMIT ${MAX_MATCHES_PER_TERM}
  `;
  return rows.map((row) => row.id);
}

function keep(key: string, search: KeptSearch) {
  // Deleting first moves the entry to the end, so the oldest is dropped below.
  kept.delete(key);
  kept.set(key, search);
  for (const [oldest, { expiresAt }] of kept) {
    if (kept.size <= MAX_KEPT_SEARCHES && expiresAt > Date.now()) break;
    kept.delete(oldest);
  }
}

// One or two plain letters are in nearly every body and only cost time. In
// other scripts a single character can be a word.
function isSearchable(term: string) {
  if (/\p{Cc}/u.test(term)) return false;
  return /[^\p{ASCII}]/u.test(term) || term.trim().length > 2;
}

function folderRank(role: string | null) {
  const rank = FOLDER_ORDER.indexOf(role);
  return rank === -1 ? FOLDER_ORDER.length : rank;
}

function getErrorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "error";
}
