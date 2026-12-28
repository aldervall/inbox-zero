import type { ImapFlow } from "imapflow";
import type { ParsedMail } from "mailparser";
import type { ImapFolder } from "@/generated/prisma/client";
import { withImapConnection } from "@/utils/imap/client";
import { DEFAULT_FOLDER_NAME } from "@/utils/imap/folders";
import {
  ImapMessageNotFoundError,
  type IndexedMessage,
  messageInclude,
} from "@/utils/imap/messages";
import { parseSource } from "@/utils/imap/parse";
import type { MailServerSettings } from "@/utils/imap/settings";
import { indexFolders, indexUids } from "@/utils/imap/sync";
import type { OutlookSystemFolder } from "@/utils/outlook/folders";
import prisma from "@/utils/prisma";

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
      await this.inFolder(folder.path, true, async (client) => {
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
      await this.inFolder(folder.path, false, (client) =>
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
    const moving = messages.filter((row) => row.folderId !== target.id);
    for (const [folder, rows] of groupByFolder(moving)) {
      const uids = rows.map((row) => Number(row.uid)).join(",");
      // The index is updated before the connection is released, so a waiting
      // sync cannot see the move without it.
      await this.inFolder(folder.path, false, async (client) => {
        const result = await client.messageMove(uids, target.path, {
          uid: true,
        });
        if (!result)
          throw new Error("The mail server refused to move the mail");
        for (const row of rows) {
          // Without a reported uid the next sync finds it by its Message-ID.
          const uid = result.uidMap?.get(Number(row.uid)) ?? null;
          await prisma.imapMessage.update({
            where: { id: row.id },
            data: { folderId: target.id, uid },
          });
        }
      });
    }
  }

  /** Permanently removes a message, for drafts that were sent or replaced. */
  async remove(message: IndexedMessage) {
    const { folder, uid } = message;
    if (!folder || uid === null) return;
    await this.inFolder(folder.path, false, async (client) => {
      await this.removeUid(client, Number(uid));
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
      const appended = await this.appendRaw(client, folder, raw, flags);
      await indexUids(client, this.mailboxId, folder, [appended]);
      return appended;
    });
    return prisma.imapMessage.findUniqueOrThrow({
      where: { folderId_uid: { folderId: folder.id, uid } },
      include: messageInclude,
    });
  }

  /** Stores a new version of a draft under the id it already has. */
  async replaceDraft(message: IndexedMessage, raw: Buffer) {
    const { folder, uid } = message;
    if (!folder || uid === null) throw new ImapMessageNotFoundError();
    await this.connected(async (client) => {
      const newUid = await this.appendRaw(client, folder, raw, [
        "\\Draft",
        "\\Seen",
      ]);
      await indexUids(client, this.mailboxId, folder, [newUid]);
      const next = await prisma.imapMessage.findUniqueOrThrow({
        where: { folderId_uid: { folderId: folder.id, uid: newUid } },
      });
      await prisma.imapMessage.delete({ where: { id: next.id } });
      await prisma.imapMessage.update({
        where: { id: message.id },
        data: {
          ...next,
          id: message.id,
          threadId: message.threadId,
          labelIds: message.labelIds,
          createdAt: message.createdAt,
        },
      });
      const lock = await client.getMailboxLock(folder.path);
      try {
        await this.removeUid(client, Number(uid));
      } finally {
        lock.release();
      }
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
    path: string,
    readOnly: boolean,
    task: (client: ImapFlow) => Promise<T>,
  ) {
    return this.connected(async (client) => {
      const lock = await client.getMailboxLock(path, { readOnly });
      try {
        return await task(client);
      } finally {
        lock.release();
      }
    });
  }

  private async appendRaw(
    client: ImapFlow,
    folder: ImapFolder,
    raw: Buffer,
    flags: string[],
  ): Promise<number> {
    const result = await client.append(folder.path, raw, flags);
    if (!result)
      throw new Error("The mail server refused to store the message");
    if (result.uid) return result.uid;

    const { messageId } = await parseSource(raw);
    const lock = await client.getMailboxLock(folder.path, { readOnly: true });
    try {
      const found = await client.search(
        { header: { "message-id": messageId ?? "" } },
        { uid: true },
      );
      const uid = found ? found.at(-1) : undefined;
      if (!uid) throw new Error("The stored message could not be found");
      return uid;
    } finally {
      lock.release();
    }
  }

  private async removeUid(client: ImapFlow, uid: number) {
    // Without UIDPLUS a delete also purges whatever other mail happens to be
    // marked deleted in this folder, so only mark this one.
    if (client.capabilities.has("UIDPLUS")) {
      await client.messageDelete(String(uid), { uid: true });
    } else {
      await client.messageFlagsAdd(String(uid), ["\\Deleted"], { uid: true });
    }
  }
}

function groupByFolder(messages: IndexedMessage[]) {
  const groups = new Map<string, [ImapFolder, IndexedMessage[]]>();
  for (const message of messages) {
    if (!message.folder || message.uid === null) continue;
    const group = groups.get(message.folder.id) ?? [message.folder, []];
    group[1].push(message);
    groups.set(message.folder.id, group);
  }
  return groups.values();
}
