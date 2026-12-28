import type { ImapFlow } from "imapflow";
import chunk from "lodash/chunk";
import type { ParsedMail } from "mailparser";
import type { ImapFolder } from "@/generated/prisma/client";
import { MailFolderNotFoundError } from "@/utils/email/not-found-errors";
import { withImapConnection, withSelectedFolder } from "@/utils/imap/client";
import { DEFAULT_FOLDER_NAME } from "@/utils/imap/folders";
import {
  ImapMessageNotFoundError,
  type IndexedMessage,
  messageInclude,
} from "@/utils/imap/messages";
import { parseSource } from "@/utils/imap/parse";
import type { MailServerSettings } from "@/utils/imap/settings";
import { forgetFolders, indexFolders, indexUids } from "@/utils/imap/sync";
import type { OutlookSystemFolder } from "@/utils/outlook/folders";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const logger = createScopedLogger("imap/mailbox");

// Keeps a command below the line length that servers accept.
const MAX_UIDS_PER_COMMAND = 500;

/** Changes a mailbox on the server and mirrors the result in the index. */
export class ImapMailboxClient {
  readonly mailboxId: string;
  readonly settings: MailServerSettings;

  constructor(mailboxId: string, settings: MailServerSettings) {
    this.mailboxId = mailboxId;
    this.settings = settings;
  }

  async getSources(messages: IndexedMessage[]): Promise<Map<string, Buffer>> {
    const sources = new Map<string, Buffer>();
    for (const [folder, rows] of groupByFolder(messages)) {
      const idByUid = new Map(rows.map((row) => [Number(row.uid), row.id]));
      await this.inFolder(folder, true, async (client) => {
        for await (const message of client.fetch(
          [...idByUid.keys()].join(","),
          { uid: true, source: true },
          { uid: true },
        )) {
          const id = idByUid.get(message.uid);
          if (id && message.source) sources.set(id, message.source);
        }
      });
    }
    return sources;
  }

  async getSource(message: IndexedMessage): Promise<Buffer> {
    const source = (await this.getSources([message])).get(message.id);
    if (!source) throw new ImapMessageNotFoundError();
    return source;
  }

  async getParsed(message: IndexedMessage): Promise<ParsedMail> {
    return parseSource(await this.getSource(message));
  }

  async setFlag(
    messages: IndexedMessage[],
    field: "seen" | "flagged",
    value: boolean,
  ) {
    const flag = field === "seen" ? "\\Seen" : "\\Flagged";
    const changed = messages.filter((message) => message[field] !== value);
    for (const [folder, rows] of groupByFolder(changed)) {
      const uids = rows.map((row) => Number(row.uid)).join(",");
      await this.inFolder(folder, false, (client) =>
        value
          ? client.messageFlagsAdd(uids, [flag], { uid: true })
          : client.messageFlagsRemove(uids, [flag], { uid: true }),
      );
      await prisma.imapMessage.updateMany({
        where: { id: { in: rows.map((row) => row.id) } },
        data: { [field]: value },
      });
    }
  }

  async move(messages: IndexedMessage[], target: ImapFolder) {
    for (const [, group] of groupByFolder(messages)) {
      // The index is updated before the connection is released, so a waiting
      // sync cannot see the move without it.
      await this.connected(async (client) => {
        // Read again: another action may have moved the mail while this waited.
        const current = await this.reload(group);
        for (const [folder, rows] of groupByFolder(current)) {
          if (folder.id === target.id) continue;
          const uids = rows.map((row) => Number(row.uid));
          const uidMap = await withSelectedFolder(
            client,
            folder,
            { readOnly: false },
            () => moveUids(client, uids, target),
          );
          for (const row of rows) {
            const uid =
              uidMap?.get(Number(row.uid)) ??
              (await findUid(client, target.path, row.rfc822MessageId));
            await prisma.imapMessage.update({
              where: { id: row.id },
              data: { folderId: target.id, uid },
            });
          }
        }
      });
    }
  }

  /** Permanently removes a message, for drafts that were sent or replaced. */
  async remove(message: IndexedMessage) {
    await this.connected(async (client) => {
      const [current] = await this.reload([message]);
      if (!current?.folder || current.uid === null) return;
      await withSelectedFolder(
        client,
        current.folder,
        { readOnly: false },
        () => removeUid(client, Number(current.uid)),
      );
      await prisma.imapMessage.update({
        where: { id: message.id },
        data: { uid: null, deletedAt: new Date() },
      });
    });
  }

  /** Adds a message to a folder and returns its index entry. */
  async append(
    role: Exclude<OutlookSystemFolder, "INBOX">,
    raw: Buffer,
    flags: string[],
  ): Promise<IndexedMessage> {
    const folder = await this.getOrCreateRoleFolder(role);
    const uid = await this.connected(async (client) => {
      const appended = await appendRaw(client, folder, raw, flags);
      await indexUids(client, this.mailboxId, folder, [appended], logger);
      return appended;
    });
    return prisma.imapMessage.findUniqueOrThrow({
      where: { folderId_uid: { folderId: folder.id, uid } },
      include: messageInclude,
    });
  }

  /**
   * Stores a new version of a draft under the id it already has. Reading and
   * replacing are one step, so that two edits cannot undo each other.
   */
  async editDraft(
    draftId: string,
    edit: (current: ParsedMail) => Promise<Buffer>,
  ) {
    await this.connected(async (client) => {
      const draft = await prisma.imapMessage.findFirst({
        where: {
          id: draftId,
          mailboxId: this.mailboxId,
          deletedAt: null,
          folder: { role: "DRAFT" },
        },
        include: messageInclude,
      });
      if (!draft?.folder || draft.uid === null) {
        throw new ImapMessageNotFoundError();
      }
      const { folder } = draft;
      const uid = Number(draft.uid);
      const source = await withSelectedFolder(
        client,
        folder,
        { readOnly: true },
        async () =>
          (await client.fetchOne(
            String(uid),
            { source: true },
            { uid: true },
          )) || null,
      );
      if (!source?.source) throw new ImapMessageNotFoundError();
      const raw = await edit(await parseSource(source.source));

      const newUid = await appendRaw(client, folder, raw, [
        "\\Draft",
        "\\Seen",
      ]);
      await indexUids(client, this.mailboxId, folder, [newUid], logger);
      const next = await prisma.imapMessage.findUniqueOrThrow({
        where: { folderId_uid: { folderId: folder.id, uid: newUid } },
      });
      await prisma.$transaction([
        prisma.imapMessage.delete({ where: { id: next.id } }),
        prisma.imapMessage.update({
          where: { id: draft.id },
          data: {
            ...next,
            id: draft.id,
            threadId: draft.threadId,
            labelIds: draft.labelIds,
            createdAt: draft.createdAt,
          },
        }),
      ]);
      await withSelectedFolder(client, folder, { readOnly: false }, () =>
        removeUid(client, uid),
      );
    });
  }

  async getRoleFolder(role: OutlookSystemFolder) {
    return prisma.imapFolder.findFirst({
      where: { mailboxId: this.mailboxId, role },
    });
  }

  async getOrCreateRoleFolder(role: OutlookSystemFolder): Promise<ImapFolder> {
    const existing = await this.getRoleFolder(role);
    if (existing) return existing;
    await this.connected((client) => indexFolders(client, this.mailboxId));
    const discovered = await this.getRoleFolder(role);
    if (discovered) return discovered;
    if (role === "INBOX") throw new Error("The mailbox has no inbox");
    const created = await this.createFolder(DEFAULT_FOLDER_NAME[role]);
    return prisma.imapFolder.update({
      where: { id: created.id },
      data: { role },
    });
  }

  async createFolder(path: string | string[]): Promise<ImapFolder> {
    return this.connected(async (client) => {
      await indexFolders(client, this.mailboxId);
      const created = await client.mailboxCreate(path);
      const status = await client.status(created.path, { uidValidity: true });
      const listed = (await client.list()).find(
        (folder) => folder.path === created.path,
      );
      const data = {
        name: listed?.name ?? created.path,
        delimiter: listed?.delimiter ?? null,
        uidValidity: status ? (status.uidValidity ?? BigInt(0)) : BigInt(0),
      };
      return prisma.imapFolder.upsert({
        where: {
          mailboxId_path: { mailboxId: this.mailboxId, path: created.path },
        },
        create: { ...data, path: created.path, mailboxId: this.mailboxId },
        update: data,
      });
    });
  }

  /** Deletes a folder after moving all its mail, indexed or not, to Trash. */
  async deleteFolder(folder: ImapFolder) {
    const trash = await this.getOrCreateRoleFolder("TRASH");
    await this.connected(async (client) => {
      const lock = await client.getMailboxLock(folder.path);
      try {
        while (true) {
          const remaining = await client.search({ all: true }, { uid: true });
          // A failed search returns false, which must not pass for empty.
          if (!remaining) {
            throw new Error("The mail server could not list the folder");
          }
          if (!remaining.length) break;
          const moved = await client.messageMove("1:*", trash.path);
          if (!moved) {
            throw new Error("The mail server refused to move the mail");
          }
          for (const [from, to] of moved.uidMap ?? []) {
            await prisma.imapMessage.updateMany({
              where: { folderId: folder.id, uid: from },
              data: { folderId: trash.id, uid: to },
            });
          }
          // The server must confirm the folder is empty before it is deleted.
          await client.noop();
        }
      } finally {
        lock.release();
      }
      await prisma.imapMessage.updateMany({
        where: { folderId: folder.id },
        data: { uid: null },
      });
      await client.mailboxDelete(folder.path);
      await prisma.imapFolder.delete({ where: { id: folder.id } });
    });
  }

  async renameFolder(folder: ImapFolder, name: string) {
    const delimiter = folder.delimiter ?? "/";
    const parents = folder.path.split(delimiter).slice(0, -1);
    const path = [...parents, name].join(delimiter);
    await this.connected((client) => client.mailboxRename(folder.path, path));
    const affected = await prisma.imapFolder.findMany({
      where: {
        mailboxId: this.mailboxId,
        path: { startsWith: `${folder.path}${delimiter}` },
      },
    });
    for (const child of affected) {
      await prisma.imapFolder.update({
        where: { id: child.id },
        data: { path: path + child.path.slice(folder.path.length) },
      });
    }
    await prisma.imapFolder.update({
      where: { id: folder.id },
      data: { path, name },
    });
  }

  connected<T>(task: (client: ImapFlow) => Promise<T>) {
    return withImapConnection(this.mailboxId, this.settings.imap, task);
  }

  private inFolder<T>(
    folder: ImapFolder,
    readOnly: boolean,
    task: (client: ImapFlow) => Promise<T>,
  ) {
    return this.connected((client) =>
      withSelectedFolder(client, folder, { readOnly }, () => task(client)),
    );
  }

  private reload(messages: IndexedMessage[]) {
    return prisma.imapMessage.findMany({
      where: {
        id: { in: messages.map((message) => message.id) },
        mailboxId: this.mailboxId,
        deletedAt: null,
      },
      include: messageInclude,
    });
  }
}

/** Returns the new uid of each message, if the server reports them. */
async function moveUids(client: ImapFlow, uids: number[], target: ImapFolder) {
  const range = uids.join(",");
  // Without either extension a move ends in an expunge of the whole folder,
  // which would purge mail that another program marked deleted.
  const canMove =
    client.capabilities.has("MOVE") || client.capabilities.has("UIDPLUS");
  const result = canMove
    ? await client.messageMove(range, target.path, { uid: true })
    : await client.messageCopy(range, target.path, { uid: true });
  if (!result) {
    const listed = await client.list();
    if (listed.some(({ path }) => path === target.path)) {
      throw new Error("The mail server refused to move the mail");
    }
    // Another mail program removed it since the last sync.
    await forgetFolders([target.id]);
    throw new MailFolderNotFoundError(target.id);
  }
  if (!canMove) {
    await client.messageFlagsAdd(range, ["\\Deleted"], { uid: true });
  }
  return result.uidMap;
}

async function appendRaw(
  client: ImapFlow,
  folder: ImapFolder,
  raw: Buffer,
  flags: string[],
): Promise<number> {
  const result = await client.append(folder.path, raw, flags);
  if (!result) throw new Error("The mail server refused to store the message");
  if (result.uid) return result.uid;
  const { messageId } = await parseSource(raw);
  const uid = await findUid(client, folder.path, messageId);
  if (!uid) throw new Error("The stored message could not be found");
  return uid;
}

// For servers that do not report the uid of mail they stored or moved.
async function findUid(
  client: ImapFlow,
  path: string,
  messageId: string | null | undefined,
): Promise<number | null> {
  if (!messageId) return null;
  const lock = await client.getMailboxLock(path, { readOnly: true });
  try {
    const found = await client.search(
      { header: { "message-id": messageId } },
      { uid: true },
    );
    return found ? (found.at(-1) ?? null) : null;
  } finally {
    lock.release();
  }
}

async function removeUid(client: ImapFlow, uid: number) {
  // Without UIDPLUS a delete also purges whatever other mail happens to be
  // marked deleted in this folder, so only mark this one.
  const removed = client.capabilities.has("UIDPLUS")
    ? await client.messageDelete(String(uid), { uid: true })
    : await client.messageFlagsAdd(String(uid), ["\\Deleted"], { uid: true });
  if (!removed)
    throw new Error("The mail server refused to remove the message");
}

function groupByFolder(messages: IndexedMessage[]) {
  const groups = new Map<string, [ImapFolder, IndexedMessage[]]>();
  for (const message of messages) {
    if (!message.folder || message.uid === null) continue;
    const group = groups.get(message.folder.id) ?? [message.folder, []];
    group[1].push(message);
    groups.set(message.folder.id, group);
  }
  return [...groups.values()].flatMap(([folder, rows]) =>
    chunk(rows, MAX_UIDS_PER_COMMAND).map(
      (part): [ImapFolder, IndexedMessage[]] => [folder, part],
    ),
  );
}
