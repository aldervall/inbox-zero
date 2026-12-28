import type { FetchMessageObject, ImapFlow, ListResponse } from "imapflow";
import { simpleParser } from "mailparser";
import type { Prisma } from "@/generated/prisma/client";
import {
  type ImapSettings,
  withImapConnection,
  withSelectedFolder,
} from "@/utils/imap/client";
import { resolveFolderRoles } from "@/utils/imap/folders";
import {
  findPreviewPart,
  formatAddresses,
  headerText,
  type PreviewPart,
  previewText,
  structureHasAttachment,
} from "@/utils/imap/parse";
import { parseMessageIds, threadIdFromHeaders } from "@/utils/imap/threading";
import type { Logger } from "@/utils/logger";
import prisma from "@/utils/prisma";

// Small enough that opening or moving mail is not held up by a large import.
const IMPORT_BATCH_SIZE = 100;
const PREVIEW_BYTES = 4096;
const UPDATE_CHUNK_SIZE = 1000;
const HEADERS = [
  "message-id",
  "in-reply-to",
  "references",
  "from",
  "to",
  "cc",
  "bcc",
  "reply-to",
  "subject",
  "date",
  "list-unsubscribe",
  "list-unsubscribe-post",
];

type FolderScan = {
  folderId: string;
  path: string;
  uidValidity: bigint;
  syncState: string | null;
  newUids: number[];
};

type ImportedMessage = Omit<
  Prisma.ImapMessageCreateManyInput,
  "id" | "threadId" | "mailboxId"
> & { uid: number; folderId: string; references: string[] };

declare global {
  var imapSyncs: Map<string, Promise<void>> | undefined;
}

// Shared by every copy of this module in the process, like the connections.
globalThis.imapSyncs ??= new Map();
const running = globalThis.imapSyncs;

/** Brings the local index up to date. Concurrent calls share one run. */
export function syncImapMailbox(input: {
  mailboxId: string;
  settings: ImapSettings;
  logger: Logger;
}): Promise<void> {
  const existing = running.get(input.mailboxId);
  if (existing) return existing;
  const run = runSync(input).finally(() => running.delete(input.mailboxId));
  running.set(input.mailboxId, run);
  return run;
}

async function runSync({
  mailboxId,
  settings,
  logger,
}: {
  mailboxId: string;
  settings: ImapSettings;
  logger: Logger;
}) {
  await prisma.imapMailbox.upsert({
    where: { emailAccountId: mailboxId },
    create: { emailAccountId: mailboxId },
    update: {},
  });

  const scans = await withImapConnection(mailboxId, settings, (client) =>
    scanFolders(client, mailboxId),
  );

  let imported = 0;
  for (const scan of scans) {
    // Newest first, so recent mail shows up early in a large first import.
    const uids = scan.newUids.sort((a, b) => b - a);
    for (let start = 0; start < uids.length; start += IMPORT_BATCH_SIZE) {
      const batch = uids.slice(start, start + IMPORT_BATCH_SIZE);
      const messages = await withImapConnection(mailboxId, settings, (client) =>
        fetchMessages(client, scan, batch),
      );
      await storeMessages(mailboxId, messages, logger);
      imported += messages.length;
    }
  }

  // Whatever vanished from its folder and did not turn up in another is gone.
  await prisma.imapMessage.updateMany({
    where: { mailboxId, uid: null, deletedAt: null },
    data: { deletedAt: new Date() },
  });
  for (const scan of scans) {
    await prisma.imapFolder.updateMany({
      where: { id: scan.folderId },
      data: { syncState: scan.syncState },
    });
  }
  const now = new Date();
  await prisma.imapMailbox.update({
    where: { emailAccountId: mailboxId },
    data: { lastSyncedAt: now },
  });
  await prisma.imapMailbox.updateMany({
    where: { emailAccountId: mailboxId, initializedAt: null },
    data: { initializedAt: now },
  });
  if (imported) logger.info("Synced IMAP mailbox", { imported });
}

async function listFolders(client: ImapFlow): Promise<ListResponse[]> {
  return (
    await client.list({
      statusQuery: {
        messages: true,
        uidNext: true,
        uidValidity: true,
        highestModseq: true,
      },
    })
  ).filter((folder) => !folder.flags.has("\\Noselect") && folder.status);
}

async function scanFolders(
  client: ImapFlow,
  mailboxId: string,
): Promise<FolderScan[]> {
  await leaveSelectedFolder(client);
  const listed = await listFolders(client);
  const roles = resolveFolderRoles(listed);
  const known = new Map(
    (await prisma.imapFolder.findMany({ where: { mailboxId } })).map(
      (folder) => [folder.path, folder],
    ),
  );

  const removed = [...known.values()].filter(
    (folder) => !listed.some(({ path }) => path === folder.path),
  );
  if (removed.length) {
    await forgetFolders(removed.map((folder) => folder.id));
  }

  const scans: FolderScan[] = [];
  for (const folder of listed) {
    const uidValidity = folder.status?.uidValidity ?? BigInt(0);
    const role = roles.get(folder.path) ?? null;
    const previous = known.get(folder.path);
    const renumbered = previous && previous.uidValidity !== uidValidity;
    const store = prisma.imapFolder.upsert({
      where: { mailboxId_path: { mailboxId, path: folder.path } },
      create: {
        mailboxId,
        path: folder.path,
        name: folder.name,
        delimiter: folder.delimiter,
        role,
        uidValidity,
      },
      update: {
        name: folder.name,
        delimiter: folder.delimiter,
        role,
        uidValidity,
      },
    });
    // Together, so that a crash cannot leave old uids looking valid.
    const stored = renumbered
      ? (
          await prisma.$transaction([
            prisma.imapMessage.updateMany({
              where: { folderId: previous.id },
              data: { uid: null },
            }),
            store,
          ])
        )[1]
      : await store;
    const syncState = folderSyncState(folder);
    if (syncState && !renumbered && previous?.syncState === syncState) continue;
    scans.push({
      folderId: stored.id,
      path: folder.path,
      uidValidity,
      syncState,
      newUids: await reconcileFolder(client, stored, folder),
    });
  }
  return scans;
}

// A server reports the open folder as this session last saw it, hiding what
// other clients changed since. A plain CLOSE would also expunge, permanently
// removing mail another client has marked deleted.
async function leaveSelectedFolder(client: ImapFlow) {
  if (!client.mailbox) return;
  if (client.capabilities.has("UNSELECT")) {
    // The library's types omit this method, and its public mailboxClose() expunges.
    await (
      client as ImapFlow & {
        run(command: "CLOSE", options: { unselect: true }): Promise<unknown>;
      }
    ).run("CLOSE", { unselect: true });
  } else {
    await client.noop();
  }
}

/** Applies deletions and flag changes, and returns the uids not indexed yet. */
async function reconcileFolder(
  client: ImapFlow,
  stored: { id: string; path: string; uidValidity: bigint },
  folder: ListResponse,
): Promise<number[]> {
  const server = new Map<number, Flags>();
  if (folder.status?.messages) {
    await withSelectedFolder(client, stored, { readOnly: true }, async () => {
      for await (const message of client.fetch("1:*", {
        uid: true,
        flags: true,
      })) {
        // Mail marked deleted is only waiting to be purged.
        if (message.flags?.has("\\Deleted")) continue;
        server.set(message.uid, readFlags(message.flags));
      }
    });
  }

  const indexed = await prisma.imapMessage.findMany({
    where: { folderId: stored.id, uid: { not: null } },
    select: { id: true, uid: true, seen: true, flagged: true, draft: true },
  });
  const vanished: string[] = [];
  const changed = new Map<string, { flags: Flags; ids: string[] }>();
  for (const row of indexed) {
    const uid = Number(row.uid);
    const flags = server.get(uid);
    if (!flags) {
      vanished.push(row.id);
      continue;
    }
    server.delete(uid);
    if (
      flags.seen !== row.seen ||
      flags.flagged !== row.flagged ||
      flags.draft !== row.draft
    ) {
      const key = JSON.stringify(flags);
      const group = changed.get(key) ?? { flags, ids: [] };
      group.ids.push(row.id);
      changed.set(key, group);
    }
  }
  await updateInChunks(vanished, { uid: null });
  for (const { flags, ids } of changed.values()) {
    await updateInChunks(ids, flags);
  }
  return [...server.keys()];
}

/**
 * Makes sure the mailbox and its folders are known, so that mail can be saved
 * before the first sync has finished.
 */
export async function indexFolders(client: ImapFlow, mailboxId: string) {
  const listed = await listFolders(client);
  const roles = resolveFolderRoles(listed);
  await prisma.imapMailbox.upsert({
    where: { emailAccountId: mailboxId },
    create: { emailAccountId: mailboxId },
    update: {},
  });
  await prisma.imapFolder.createMany({
    data: listed.map((folder) => ({
      mailboxId,
      path: folder.path,
      name: folder.name,
      delimiter: folder.delimiter,
      role: roles.get(folder.path),
      uidValidity: folder.status?.uidValidity ?? BigInt(0),
    })),
    skipDuplicates: true,
  });
}

/** Drops folders the server no longer has. The next sync settles their mail. */
export async function forgetFolders(ids: string[]) {
  await prisma.imapMessage.updateMany({
    where: { folderId: { in: ids } },
    data: { uid: null },
  });
  await prisma.imapFolder.deleteMany({ where: { id: { in: ids } } });
}

/** Indexes messages this app just added to a folder. */
export async function indexUids(
  client: ImapFlow,
  mailboxId: string,
  folder: { id: string; path: string; uidValidity: bigint },
  uids: number[],
  logger: Logger,
) {
  const messages = await fetchMessages(
    client,
    {
      folderId: folder.id,
      path: folder.path,
      uidValidity: folder.uidValidity,
    },
    uids,
  );
  await storeMessages(mailboxId, messages, logger);
}

async function fetchMessages(
  client: ImapFlow,
  scan: Pick<FolderScan, "folderId" | "path" | "uidValidity">,
  uids: number[],
): Promise<ImportedMessage[]> {
  return withSelectedFolder(client, scan, { readOnly: true }, async () => {
    const fetched: FetchMessageObject[] = [];
    for await (const message of client.fetch(
      uids.join(","),
      {
        uid: true,
        flags: true,
        internalDate: true,
        size: true,
        bodyStructure: true,
        headers: HEADERS,
      },
      { uid: true },
    )) {
      fetched.push(message);
    }
    const snippets = await fetchSnippets(client, fetched);
    return await Promise.all(
      fetched.map((message) =>
        toImportedMessage(message, scan.folderId, snippets.get(message.uid)),
      ),
    );
  });
}

async function fetchSnippets(client: ImapFlow, messages: FetchMessageObject[]) {
  const snippets = new Map<number, string>();
  const byPart = new Map<string, Map<number, PreviewPart>>();
  for (const message of messages) {
    const preview = findPreviewPart(message.bodyStructure);
    if (!preview) continue;
    const group = byPart.get(preview.part) ?? new Map<number, PreviewPart>();
    group.set(message.uid, preview);
    byPart.set(preview.part, group);
  }
  for (const [part, group] of byPart) {
    for await (const message of client.fetch(
      [...group.keys()].join(","),
      {
        uid: true,
        bodyParts: [{ key: part, start: 0, maxLength: PREVIEW_BYTES }],
      },
      { uid: true },
    )) {
      const preview = group.get(message.uid);
      const chunk = message.bodyParts?.get(part);
      if (preview && chunk) {
        snippets.set(message.uid, await previewText(preview, chunk));
      }
    }
  }
  return snippets;
}

async function toImportedMessage(
  message: FetchMessageObject,
  folderId: string,
  snippet = "",
): Promise<ImportedMessage> {
  const mail = await simpleParser(message.headers ?? Buffer.alloc(0));
  const internalDate = new Date(
    message.internalDate ?? mail.date ?? Date.now(),
  );
  return {
    folderId,
    uid: message.uid,
    rfc822MessageId: parseMessageIds(headerText(mail, "message-id"))[0] ?? null,
    inReplyTo: parseMessageIds(headerText(mail, "in-reply-to"))[0] ?? null,
    references: parseMessageIds(headerText(mail, "references")),
    subject: clean(mail.subject),
    from: clean(formatAddresses(mail.from)),
    to: clean(formatAddresses(mail.to)),
    cc: clean(formatAddresses(mail.cc)) || null,
    bcc: clean(formatAddresses(mail.bcc)) || null,
    replyTo: clean(formatAddresses(mail.replyTo)) || null,
    dateHeader: clean(headerText(mail, "date")) || null,
    listUnsubscribe: clean(headerText(mail, "list-unsubscribe")) || null,
    listUnsubscribePost:
      clean(headerText(mail, "list-unsubscribe-post")) || null,
    snippet: clean(snippet),
    internalDate,
    size: message.size ?? 0,
    hasAttachment: structureHasAttachment(message.bodyStructure),
    ...readFlags(message.flags),
  };
}

async function storeMessages(
  mailboxId: string,
  messages: ImportedMessage[],
  logger: Logger,
) {
  // Oldest first, so a reply finds the thread of the message it answers.
  const sorted = [...messages].sort(
    (a, b) =>
      new Date(a.internalDate).getTime() - new Date(b.internalDate).getTime(),
  );
  for (const message of sorted) {
    try {
      await storeMessage(mailboxId, message);
    } catch (error) {
      // One odd message must not stop every later sync. If the database itself
      // is the problem, this fails too and the sync is tried again.
      await storeMessage(mailboxId, withoutUntrustedHeaders(message));
      logger.warn("Indexed a message without its headers", {
        error,
        uid: message.uid,
      });
    }
  }
}

async function storeMessage(mailboxId: string, message: ImportedMessage) {
  if (await reattachMovedMessage(mailboxId, message)) return;
  const id = crypto.randomUUID();
  await prisma.imapMessage.createMany({
    data: {
      ...message,
      id,
      mailboxId,
      threadId: await resolveThreadId(mailboxId, id, message),
    },
    // Another path, such as sending, may have indexed it already.
    skipDuplicates: true,
  });
}

function withoutUntrustedHeaders(message: ImportedMessage): ImportedMessage {
  return {
    ...message,
    rfc822MessageId: null,
    inReplyTo: null,
    references: [],
    subject: message.subject?.slice(0, 500),
    from: message.from?.slice(0, 500),
    to: "",
    cc: null,
    bcc: null,
    replyTo: null,
    dateHeader: null,
    listUnsubscribe: null,
    listUnsubscribePost: null,
    snippet: "",
  };
}

// A message another mail client moved vanishes from one folder and appears in
// another. Keeping its row keeps its id, labels and automation history.
async function reattachMovedMessage(
  mailboxId: string,
  message: ImportedMessage,
) {
  if (!message.rfc822MessageId) return false;
  const orphan = await prisma.imapMessage.findFirst({
    where: {
      mailboxId,
      uid: null,
      deletedAt: null,
      rfc822MessageId: message.rfc822MessageId,
    },
    select: { id: true },
  });
  if (!orphan) return false;
  const { folderId, uid, seen, flagged, draft } = message;
  await prisma.imapMessage.update({
    where: { id: orphan.id },
    data: { folderId, uid, seen, flagged, draft },
  });
  return true;
}

export async function resolveThreadId(
  mailboxId: string,
  id: string,
  message: {
    rfc822MessageId?: string | null;
    inReplyTo?: string | null;
    references: string[];
  },
): Promise<string> {
  const ancestors = [
    ...new Set([
      ...message.references,
      ...(message.inReplyTo ? [message.inReplyTo] : []),
    ]),
  ];
  const related = ancestors.length
    ? await prisma.imapMessage.findFirst({
        where: { mailboxId, rfc822MessageId: { in: ancestors } },
        orderBy: { internalDate: "desc" },
        select: { threadId: true },
      })
    : null;
  return (
    related?.threadId ??
    threadIdFromHeaders({
      id,
      rfc822MessageId: message.rfc822MessageId ?? null,
      inReplyTo: message.inReplyTo ?? null,
      references: message.references,
    })
  );
}

type Flags = { seen: boolean; flagged: boolean; draft: boolean };

function readFlags(flags: Set<string> | undefined): Flags {
  return {
    seen: flags?.has("\\Seen") ?? false,
    flagged: flags?.has("\\Flagged") ?? false,
    draft: flags?.has("\\Draft") ?? false,
  };
}

// Without a modification counter a flag change is invisible in the folder
// status, so such folders are compared in full every time.
function folderSyncState({ status }: ListResponse): string | null {
  if (!status?.highestModseq) return null;
  return [
    status.uidValidity,
    status.uidNext,
    status.messages,
    status.highestModseq,
  ].join(":");
}

async function updateInChunks(
  ids: string[],
  data: Prisma.ImapMessageUpdateManyMutationInput,
) {
  for (let start = 0; start < ids.length; start += UPDATE_CHUNK_SIZE) {
    await prisma.imapMessage.updateMany({
      where: { id: { in: ids.slice(start, start + UPDATE_CHUNK_SIZE) } },
      data,
    });
  }
}

// Postgres rejects NUL characters, which malformed mail does contain.
function clean(value: string | null | undefined) {
  return (value ?? "").replaceAll("\u0000", "");
}
