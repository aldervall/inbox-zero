import { createHash } from "node:crypto";
import type { ParsedMail } from "mailparser";
import type { Attachment as MailAttachment } from "nodemailer/lib/mailer";
import { type ImapFolder, Prisma } from "@/generated/prisma/client";
import { EmailSendOperationStatus } from "@/generated/prisma/enums";
import type { DraftAttachmentMetadata } from "@/utils/actions/draft-attachments.validation";
import type { LocalMailSyncRequest } from "@/utils/actions/local-mail-sync.validation";
import { handlePreviousDraftDeletion } from "@/utils/ai/choose-rule/draft-management";
import { shouldSkipAutoDraft } from "@/utils/auto-draft";
import { canonicalizeEmailAddress, extractEmailAddress } from "@/utils/email";
import type { EmailContact } from "@/utils/email/contact";
import { assertDraftAttachmentLimits } from "@/utils/email/draft-attachment-upload";
import { getLatestNonDraftMessage } from "@/utils/email/latest-message";
import type { LocalMailSyncResponse } from "@/utils/email/local-mail-sync-types";
import {
  decodeMailboxSyncCursor,
  encodeMailboxSyncCursor,
} from "@/utils/email/mailbox-sync";
import { getMessageTimestamp } from "@/utils/email/message-timestamp";
import {
  MailFolderNotFoundError,
  MailThreadNotFoundError,
} from "@/utils/email/not-found-errors";
import {
  buildReplyAllRecipients,
  formatCcList,
  mergeAndDedupeRecipients,
} from "@/utils/email/reply-all";
import { renderReplyBodyHtml } from "@/utils/email/reply-body-html";
import type { SendAsAddress } from "@/utils/email/send-as";
import { extractSignatureFromHtml } from "@/utils/email/signature-extraction";
import { formatReplySubject } from "@/utils/email/subject";
import type {
  BulkArchiveResult,
  BulkArchiveThread,
  DraftAttachmentsResult,
  DraftAttachmentUploadStart,
  EmailFilter,
  EmailFolderCount,
  EmailLabel,
  EmailLabelColor,
  EmailLabelUpdate,
  EmailProvider,
  EmailSignature,
  EmailThread,
  GetThreadOptions,
  MailboxSyncPage,
  ProviderMailboxSearch,
  SentMessagePage,
} from "@/utils/email/types";
import { DraftNotFoundError, SafeError } from "@/utils/error";
import { forwardEmailHtml, forwardEmailSubject } from "@/utils/gmail/forward";
import {
  buildReplyMessageText,
  convertTextToHtmlParagraphs,
} from "@/utils/gmail/mail";
import { createReplyContent } from "@/utils/gmail/reply";
import { searchBodies } from "@/utils/imap/body-search";
import { searchMailboxContacts } from "@/utils/imap/contacts";
import {
  buildOutgoingMail,
  type OutgoingMail,
  outgoingFromParsed,
  sendRawMail,
  threadingFor,
  UncertainDeliveryError,
  toMailAttachments,
} from "@/utils/imap/mail";
import { ImapMailboxClient } from "@/utils/imap/mailbox";
import {
  addressIs,
  escapeLike,
  ImapMessageNotFoundError,
  type IndexedMessage,
  inRole,
  labelWhere,
  type MatchBody,
  mailboxSearchWhere,
  messageInclude,
  notInRole,
  searchWhere,
  senderOrDomain,
  sentTo,
  threadsWhere,
  toParsedMessage,
} from "@/utils/imap/messages";
import { parseSource, toContent, withContent } from "@/utils/imap/parse";
import { formatSender } from "@/utils/imap/sender";
import type { MailServerSettings } from "@/utils/imap/settings";
import {
  getGmailDefaultLabelColor,
  getLabelColor,
  type InboxZeroLabel,
  inboxZeroLabels,
  type LabelColorName,
} from "@/utils/label";
import type { Logger } from "@/utils/logger";
import {
  FOLDER_SEPARATOR,
  type OutlookFolder,
  type OutlookSystemFolder,
} from "@/utils/outlook/folders";
import prisma from "@/utils/prisma";
import { isDuplicateError } from "@/utils/prisma-helpers";
import { isDefined } from "@/utils/types";
import type { ParsedMessage } from "@/utils/types";
import type { ThreadsQuery } from "@/utils/threads/validation";
import { type SendEmailBody, toMailerAttachments } from "@/utils/types/mail";

type Where = Prisma.ImapMessageWhereInput;

const DEFAULT_PAGE_SIZE = 20;
const BODY_PAGE_PREFIX = "body.";
// Lists skip the body of larger mail. Opening the message still loads it.
const MAX_LIST_BODY_BYTES = 1024 * 1024;
// One request holds all of these in memory, attachments included.
const MAX_LOADED_BODIES = 100;
const MAX_LOADED_BYTES = 25 * 1024 * 1024;
// Nothing expires: a background task watches the mailbox. The date only keeps
// the shared renewal job from treating the account as unwatched.
const WATCH_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;

export class ImapProvider implements EmailProvider {
  readonly name = "imap";
  readonly localMailSyncStrategy = "account-history";
  private readonly mailbox: ImapMailboxClient;
  private readonly mailboxId: string;
  private readonly email: string;
  private readonly accessToken: string;
  private readonly logger: Logger;

  constructor(input: {
    emailAccountId: string;
    email: string;
    accessToken: string;
    settings: MailServerSettings;
    logger: Logger;
  }) {
    this.mailboxId = input.emailAccountId;
    this.email = input.email;
    this.accessToken = input.accessToken;
    this.logger = input.logger;
    this.mailbox = new ImapMailboxClient(input.emailAccountId, input.settings);
  }

  toJSON() {
    return { name: this.name, type: "ImapProvider" };
  }

  getAccessToken() {
    return this.accessToken;
  }

  // ---- Reading -----------------------------------------------------------

  async getMessage(
    messageId: string,
    options?: { format?: "full" | "metadata" },
  ): Promise<ParsedMessage> {
    const row = await this.findOrThrow(messageId);
    if (options?.format === "metadata") return toParsedMessage(row);
    return withContent(
      toParsedMessage(row),
      toContent(await this.mailbox.getParsed(row)),
    );
  }

  async getMessagesBatch(messageIds: string[]) {
    const rows = await this.find({ id: { in: messageIds } });
    return this.withBodies(rows);
  }

  async getMessageSource(messageId: string) {
    return this.mailbox.getSource(await this.findOrThrow(messageId));
  }

  async getMessageByRfc822MessageId(rfc822MessageId: string) {
    const bare = rfc822MessageId.trim().replace(/^<|>$/g, "");
    const [row] = await this.find({ rfc822MessageId: `<${bare}>` }, 1);
    return row ? this.getMessage(row.id) : null;
  }

  async getOriginalMessage(originalMessageId: string | undefined) {
    if (!originalMessageId) return null;
    try {
      return await this.getMessage(originalMessageId);
    } catch {
      return null;
    }
  }

  async getInboxMessages(maxResults = DEFAULT_PAGE_SIZE) {
    return this.withBodies(await this.find(inRole("INBOX"), maxResults));
  }

  async getSentMessages(maxResults = DEFAULT_PAGE_SIZE) {
    return this.withBodies(await this.find(inRole("SENT"), maxResults));
  }

  async getMessagesWithPagination(options: {
    query?: string;
    maxResults?: number;
    pageToken?: string;
    folderId?: string;
    before?: Date;
    after?: Date;
    inboxOnly?: boolean;
    unreadOnly?: boolean;
    includeDrafts?: boolean;
  }) {
    const labels = await this.labelIndex();
    const and: Where[] = [];
    if (options.folderId) and.push({ folderId: options.folderId });
    if (options.inboxOnly) and.push(inRole("INBOX"));
    if (options.query) and.push(searchWhere(options.query, labels));
    if (options.before) and.push({ internalDate: { lt: options.before } });
    if (options.after) and.push({ internalDate: { gte: options.after } });
    if (options.unreadOnly) and.push({ seen: false });
    if (!options.includeDrafts) {
      and.push({ draft: false }, notInRole("DRAFT"));
    }
    return this.messagePage({ AND: and }, options);
  }

  async getMessagesFromSender(options: {
    senderEmail: string;
    maxResults?: number;
    pageToken?: string;
    before?: Date;
    after?: Date;
  }) {
    const internalDate = { lt: options.before, gte: options.after };
    return this.messagePage(
      { AND: [addressIs("from", options.senderEmail), { internalDate }] },
      options,
    );
  }

  async getMessagesWithAttachments(options: {
    maxResults?: number;
    pageToken?: string;
  }) {
    return this.messagePage(
      { hasAttachment: true, ...notInRole("TRASH", "SPAM", "DRAFT") },
      options,
    );
  }

  async searchMessages(options: {
    query: string;
    maxResults?: number;
    pageToken?: string;
    fromEmail?: string;
    readState?: "read" | "unread";
    labelName?: string;
    folderId?: string;
    labelIds?: string[];
    includeSpamTrash?: boolean;
    folder?: "spam" | "trash";
    mailboxSearch?: ProviderMailboxSearch;
    /**
     * Also look for the words of `query` in message bodies. Off by default:
     * bulk actions run this search again after the user confirmed it, and
     * depending on how fast the server is that could match more than was shown.
     */
    searchBodies?: boolean;
  }) {
    const labels = await this.labelIndex();
    const and: Where[] = (options.labelIds ?? []).map(labelWhere);
    if (options.fromEmail) and.push(addressIs("from", options.fromEmail));
    if (options.readState) and.push({ seen: options.readState === "read" });
    if (options.folderId) and.push({ folderId: options.folderId });
    if (options.labelName) {
      const id = labels(options.labelName);
      and.push(id ? labelWhere(id) : { id: { in: [] } });
    }
    const buildWhere = (matchBody?: MatchBody): Where => ({
      AND: [
        options.mailboxSearch
          ? mailboxSearchWhere(options.mailboxSearch, matchBody)
          : searchScope(options),
        searchWhere(options.query, labels, matchBody),
        ...and,
      ],
    });
    if (!options.mailboxSearch && !options.searchBodies) {
      return this.messagePage(buildWhere(), options);
    }
    return this.withBodyMatches(buildWhere, options, (where, pageToken) =>
      this.messagePage(where, { ...options, pageToken }),
    );
  }

  async getSentMessageIds(options: {
    maxResults: number;
    after?: Date;
    before?: Date;
    pageToken?: string;
  }): Promise<SentMessagePage> {
    const { rows, nextPageToken } = await this.page(
      {
        ...inRole("SENT"),
        internalDate: { gte: options.after, lte: options.before },
      },
      options,
    );
    return {
      messages: rows.map(({ id, threadId }) => ({ id, threadId })),
      nextPageToken,
    };
  }

  async countMessages(options: { folderId?: string; labelId?: string }) {
    return prisma.imapMessage.count({
      where: this.scoped({
        AND: [
          options.folderId ? { folderId: options.folderId } : {},
          options.labelId ? labelWhere(options.labelId) : {},
        ],
      }),
    });
  }

  async countReceivedMessages(senderEmail: string, threshold: number) {
    const rows = await prisma.imapMessage.findMany({
      where: this.scoped(addressIs("from", senderEmail)),
      select: { id: true },
      take: threshold,
    });
    return rows.length;
  }

  async getInboxStats() {
    const [total, unread] = await Promise.all([
      prisma.imapMessage.count({ where: this.scoped(inRole("INBOX")) }),
      prisma.imapMessage.count({
        where: this.scoped({ ...inRole("INBOX"), seen: false }),
      }),
    ]);
    return { total, unread };
  }

  async checkIfReplySent(senderEmail: string) {
    return this.exists({ AND: [inRole("SENT"), sentTo(senderEmail)] });
  }

  async hasPreviousCommunicationsWithSenderOrDomain(options: {
    from: string;
    date: Date;
    messageId: string;
  }) {
    const contact = senderOrDomain(options.from);
    return this.exists({
      id: { not: options.messageId },
      internalDate: { lt: options.date },
      OR: [
        addressIs("from", contact),
        { AND: [inRole("SENT"), sentTo(contact)] },
      ],
    });
  }

  async getAttachment(messageId: string, attachmentId: string) {
    const content = await this.attachmentContent(messageId, attachmentId);
    return { data: content.toString("base64"), size: content.length };
  }

  async getAttachmentStream(
    messageId: string,
    attachmentId: string,
    signal?: AbortSignal,
  ) {
    const content = await this.attachmentContent(messageId, attachmentId);
    signal?.throwIfAborted();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(content));
        controller.close();
      },
    });
  }

  // ---- Threads -----------------------------------------------------------

  async getThread(
    threadId: string,
    options?: GetThreadOptions,
  ): Promise<EmailThread> {
    const rows = await this.threadRows(
      threadId,
      options?.includeDrafts ? {} : { draft: false },
    );
    options?.signal?.throwIfAborted();
    return toThread(threadId, await this.withBodies(rows, false));
  }

  async getThreadMessages(threadId: string) {
    return (await this.getThread(threadId)).messages;
  }

  async getThreadMessagesInInbox(threadId: string) {
    const rows = await this.threadRows(threadId, inRole("INBOX"));
    return this.withBodies(rows, false);
  }

  async getLatestMessageInThread(threadId: string) {
    const rows = await this.threadRows(threadId, { draft: false });
    const latest = rows.at(-1);
    return latest ? this.getMessage(latest.id) : null;
  }

  async getLatestMessageFromThreadSnapshot(
    thread: Pick<EmailThread, "id" | "messages">,
  ) {
    const latest = getLatestNonDraftMessage({
      messages: thread.messages,
      isDraft: (message) => message.labelIds?.includes("DRAFT") ?? false,
      getTimestamp: getMessageTimestamp,
    });
    if (!latest) return this.getLatestMessageInThread(thread.id);
    return latest.textPlain || latest.textHtml
      ? latest
      : this.getMessage(latest.id);
  }

  async getThreads(folderId?: string) {
    const where = folderId ? { folderId } : inRole("INBOX");
    return (await this.threadPage(where, {})).threads;
  }

  async getThreadsWithQuery(options: {
    query?: ThreadsQuery;
    maxResults?: number;
    pageToken?: string;
    messageFormat?: "full" | "metadata";
    filterThreadsBeforeHydration?: (
      candidates: Array<{ id: string; historyId?: string }>,
    ) => Promise<Set<string>>;
  }) {
    const labels = await this.labelIndex();
    return this.withBodyMatches(
      (matchBody) => threadsWhere(options.query, labels, matchBody),
      options,
      (where, pageToken) => this.threadPage(where, { ...options, pageToken }),
    );
  }

  async searchThreads(options: {
    query: string;
    maxResults?: number;
    pageToken?: string;
    messageFormat?: "full" | "metadata";
    includeSpamTrash?: boolean;
    folder?: "spam" | "trash";
    labelIds?: string[];
  }) {
    const labels = await this.labelIndex();
    return this.withBodyMatches(
      (matchBody) => ({
        AND: [
          searchScope(options),
          searchWhere(options.query, labels, matchBody),
          ...(options.labelIds ?? []).map(labelWhere),
        ],
      }),
      options,
      (where, pageToken) => this.threadPage(where, { ...options, pageToken }),
    );
  }

  async getThreadsWithLabel(options: { labelId: string; maxResults?: number }) {
    return (await this.threadPage(labelWhere(options.labelId), options))
      .threads;
  }

  async getThreadsWithParticipant(options: {
    participantEmail: string;
    maxThreads?: number;
  }) {
    const { participantEmail, maxThreads } = options;
    const { threads } = await this.threadPage(
      {
        AND: [
          notInRole("TRASH", "SPAM", "DRAFT"),
          {
            OR: [addressIs("from", participantEmail), sentTo(participantEmail)],
          },
        ],
      },
      { maxResults: maxThreads },
    );
    return threads;
  }

  async getThreadsFromSenderWithSubject(sender: string, limit: number) {
    const { threads } = await this.threadPage(
      { AND: [addressIs("from", sender), notInRole("TRASH", "SPAM")] },
      { maxResults: limit, messageFormat: "metadata" },
    );
    return threads.map((thread) => ({
      id: thread.id,
      snippet: thread.snippet,
      subject: thread.messages[0]?.subject ?? "",
    }));
  }

  async getSentThreadsExcluding(options: {
    excludeToEmails?: string[];
    excludeFromEmails?: string[];
    maxResults?: number;
  }) {
    const { threads } = await this.threadPage(
      {
        AND: [
          inRole("SENT"),
          ...(options.excludeToEmails ?? []).map((email) => ({
            NOT: addressIs("to", email),
          })),
          ...(options.excludeFromEmails ?? []).map((email) => ({
            NOT: addressIs("from", email),
          })),
        ],
      },
      { maxResults: options.maxResults, messageFormat: "metadata" },
    );
    return threads;
  }

  isSentMessage(message: ParsedMessage) {
    return message.labelIds?.includes("SENT") ?? false;
  }

  isReplyInThread(message: ParsedMessage) {
    return Boolean(message.headers["in-reply-to"]);
  }

  // ---- Moving and flags --------------------------------------------------

  async archiveMessage(messageId: string) {
    await this.archiveMessages([messageId]);
  }

  async archiveMessages(messageIds: string[], labelId?: string) {
    const rows = await this.find({ id: { in: messageIds } });
    if (labelId) await this.addLabel(rows, labelId);
    await this.moveToRole(onlyInRole(rows, "INBOX"), "ARCHIVE");
  }

  async archiveThread(threadId: string, _ownerEmail?: string) {
    const rows = await this.threadRows(threadId, inRole("INBOX"));
    await this.moveToRole(rows, "ARCHIVE");
  }

  async archiveThreadWithLabel(
    threadId: string,
    ownerEmail: string,
    labelId?: string,
  ) {
    if (labelId) await this.addLabel(await this.threadRows(threadId), labelId);
    await this.archiveThread(threadId, ownerEmail);
  }

  async bulkArchiveThreads(
    threads: BulkArchiveThread[],
  ): Promise<BulkArchiveResult> {
    const result: BulkArchiveResult = {
      succeededThreadIds: [],
      failedThreadIds: [],
    };
    for (const { threadId, messageIds } of threads) {
      try {
        await this.archiveMessages(messageIds);
        result.succeededThreadIds.push(threadId);
      } catch (error) {
        this.logger.warn("Failed to archive thread", { threadId, error });
        result.failedThreadIds.push(threadId);
      }
    }
    return result;
  }

  async bulkArchiveFromSenders(fromEmails: string[]) {
    let count = 0;
    for (const email of fromEmails) {
      count += await this.bulkArchiveSenderOrThrow(email);
    }
    return count;
  }

  async bulkArchiveSenderOrThrow(fromEmail: string) {
    const rows = await this.find({
      AND: [inRole("INBOX"), addressIs("from", fromEmail)],
    });
    await this.moveToRole(rows, "ARCHIVE");
    return rows.length;
  }

  async bulkTrashFromSenders(fromEmails: string[]) {
    for (const email of fromEmails) {
      const rows = await this.find({
        AND: [notInRole("TRASH", "SENT", "DRAFT"), addressIs("from", email)],
      });
      await this.moveToRole(rows, "TRASH");
    }
  }

  async blockUnsubscribedEmail(messageId: string) {
    await this.archiveMessage(messageId);
    await this.markMessagesReadState([messageId], true);
  }

  async trashMessages(messageIds: string[]) {
    await this.moveToRole(await this.find({ id: { in: messageIds } }), "TRASH");
  }

  async trashThread(threadId: string) {
    await this.moveToRole(await this.threadRows(threadId), "TRASH");
  }

  async untrashMessages(messageIds: string[]) {
    const rows = await this.find({ id: { in: messageIds } });
    await this.restore(onlyInRole(rows, "TRASH"));
  }

  async untrashThread(threadId: string) {
    await this.restore(await this.threadRows(threadId, inRole("TRASH")));
  }

  async unarchiveMessages(messageIds: string[]) {
    const rows = await this.find({ id: { in: messageIds } });
    await this.moveToRole(onlyInRole(rows, "ARCHIVE"), "INBOX");
  }

  async unarchiveThread(
    threadId: string,
    options?: { archiveFolderId: string },
  ) {
    const rows = await this.threadRows(
      threadId,
      options ? { folderId: options.archiveFolderId } : inRole("ARCHIVE"),
    );
    await this.moveToRole(rows, "INBOX");
  }

  async markSpam(threadId: string) {
    const rows = await this.threadRows(threadId, notInRole("SENT", "DRAFT"));
    await this.moveToRole(rows, "SPAM");
  }

  async markNotSpam(threadId: string) {
    const rows = await this.threadRows(threadId, inRole("SPAM"));
    await this.moveToRole(rows, "INBOX");
  }

  async markRead(threadId: string) {
    await this.markReadThread(threadId, true);
  }

  async markReadThread(threadId: string, read: boolean) {
    await this.mailbox.setFlag(await this.threadRows(threadId), "seen", read);
  }

  async markMessagesReadState(messageIds: string[], read: boolean) {
    const rows = await this.find({ id: { in: messageIds } });
    await this.mailbox.setFlag(rows, "seen", read);
  }

  async markMessagesStarredState(messageIds: string[], starred: boolean) {
    const rows = await this.find({ id: { in: messageIds } });
    await this.mailbox.setFlag(rows, "flagged", starred);
  }

  async starMessage(messageId: string) {
    await this.markMessagesStarredState([messageId], true);
  }

  // ---- Folders -----------------------------------------------------------

  async getFolders(): Promise<OutlookFolder[]> {
    const [folders, counts] = await Promise.all([
      this.folderRows(),
      this.folderCountMap(),
    ]);
    const byPath = new Map<string, OutlookFolder>();
    const roots: OutlookFolder[] = [];
    for (const folder of folders) {
      const count = counts.get(folder.id);
      const node: OutlookFolder = {
        id: folder.id,
        displayName: folder.name,
        childFolders: [],
        childFolderCount: 0,
        totalItemCount: count?.total ?? 0,
        unreadItemCount: count?.unread ?? 0,
        systemType: (folder.role as OutlookSystemFolder | null) ?? undefined,
      };
      byPath.set(folder.path, node);
      // Rows are sorted by path, so a parent is always placed first.
      const end = folder.delimiter
        ? folder.path.lastIndexOf(folder.delimiter)
        : -1;
      const parent =
        end > 0 ? byPath.get(folder.path.slice(0, end)) : undefined;
      if (parent) {
        parent.childFolders.push(node);
        parent.childFolderCount = parent.childFolders.length;
      } else {
        roots.push(node);
      }
    }
    return roots;
  }

  async getFolderCounts(): Promise<EmailFolderCount[]> {
    const [folders, counts] = await Promise.all([
      this.folderRows(),
      this.folderCountMap(),
    ]);
    return folders.map((folder) => ({
      id: folder.id,
      name: folder.name,
      total: counts.get(folder.id)?.total ?? 0,
      unread: counts.get(folder.id)?.unread ?? 0,
      systemType: (folder.role as OutlookSystemFolder | null) ?? undefined,
    }));
  }

  async findFolderIdByPath(folderPath: string) {
    const wanted = folderPath
      .split(folderPath.includes(FOLDER_SEPARATOR) ? FOLDER_SEPARATOR : "/")
      .map(normalizeFolderName);
    const match = (await this.folderRows()).find((folder) => {
      const parts = folder.delimiter
        ? folder.path.split(folder.delimiter)
        : [folder.path];
      const names = parts.map(normalizeFolderName);
      // Some servers keep every folder below the inbox.
      const visible =
        names[0] === "inbox" && names.length > wanted.length
          ? names.slice(1)
          : names;
      return visible.join("\n") === wanted.join("\n");
    });
    return match?.id ?? null;
  }

  async getOrCreateFolderIdByName(folderName: string) {
    const existing = await this.findFolderIdByPath(folderName);
    if (existing) return existing;
    const folder = await this.mailbox.createFolder(
      folderName
        .split(folderName.includes(FOLDER_SEPARATOR) ? FOLDER_SEPARATOR : "/")
        .map((part) => part.trim()),
    );
    return folder.id;
  }

  async moveThreadToFolder(
    threadId: string,
    _ownerEmail: string,
    folderId: string,
  ) {
    const folder = await this.findFolder(folderId);
    if (!folder) throw new MailFolderNotFoundError(folderId);
    const thread = await this.threadRows(threadId);
    if (!thread.length) throw new MailThreadNotFoundError();
    const rows = thread.filter(
      ({ folder: from }) => from?.role !== "SENT" && from?.role !== "DRAFT",
    );
    const kept = rows.filter(
      ({ folder: from }) => from?.role !== "TRASH" && from?.role !== "SPAM",
    );
    // Sorting a conversation must not bring back the part that was deleted.
    await this.mailbox.move(kept.length ? kept : rows, folder);
  }

  async renameFolder(folderId: string, name: string) {
    const folder = await this.folderOrThrow(folderId);
    if (folder.role) throw new SafeError("This folder cannot be renamed.");
    await this.mailbox.renameFolder(folder, name);
  }

  async deleteFolder(folderId: string) {
    const folder = await this.folderOrThrow(folderId);
    if (folder.role) throw new SafeError("This folder cannot be deleted.");
    await this.mailbox.deleteFolder(folder);
  }

  async getSnoozeFolderIds() {
    const [archive, inbox] = await Promise.all([
      this.mailbox.getOrCreateRoleFolder("ARCHIVE"),
      this.mailbox.getOrCreateRoleFolder("INBOX"),
    ]);
    return { archiveFolderId: archive.id, inboxFolderId: inbox.id };
  }

  // ---- Labels: kept in our database, as IMAP has no portable equivalent ---

  async getLabels(): Promise<EmailLabel[]> {
    const labels = await prisma.imapLabel.findMany({
      where: { mailboxId: this.mailboxId },
      orderBy: { name: "asc" },
    });
    return labels.map(toEmailLabel);
  }

  async getLabelById(labelId: string, options?: { throwOnError?: boolean }) {
    if (!labelWhere(labelId).labelIds) return this.getSystemLabel(labelId);
    const label = await prisma.imapLabel.findFirst({
      where: { id: labelId, mailboxId: this.mailboxId },
    });
    if (!label && options?.throwOnError) throw new Error("Label not found");
    return label ? toEmailLabel(label) : null;
  }

  async getLabelByName(name: string) {
    const label = await prisma.imapLabel.findFirst({
      where: {
        mailboxId: this.mailboxId,
        name: { equals: escapeLike(name), mode: "insensitive" },
      },
    });
    return label ? toEmailLabel(label) : null;
  }

  async createLabel(name: string) {
    const label = await prisma.imapLabel.upsert({
      where: { mailboxId_name: { mailboxId: this.mailboxId, name } },
      create: {
        mailboxId: this.mailboxId,
        name,
        backgroundColor: getLabelColor(name),
        textColor: "#000000",
      },
      update: {},
    });
    return toEmailLabel(label);
  }

  async updateLabel(labelId: string, update: EmailLabelUpdate) {
    await prisma.imapLabel.updateMany({
      where: { id: labelId, mailboxId: this.mailboxId },
      data: { name: update.name, ...update.color },
    });
  }

  async deleteLabel(labelId: string) {
    await this.removeLabel({}, labelId);
    await prisma.imapLabel.deleteMany({
      where: { id: labelId, mailboxId: this.mailboxId },
    });
  }

  async getOrCreateInboxZeroLabel(key: InboxZeroLabel) {
    const { name } = inboxZeroLabels[key];
    return (await this.getLabelByName(name)) ?? this.createLabel(name);
  }

  getDefaultLabelColor(colorName: LabelColorName): EmailLabelColor {
    return getGmailDefaultLabelColor(colorName);
  }

  async labelMessage(options: {
    messageId: string;
    labelId: string;
    labelName: string | null;
  }) {
    // Roles and flags follow from where the mail is, not from labels.
    if (!labelWhere(options.labelId).labelIds) return {};
    const existing = await this.getLabelById(options.labelId);
    if (!existing && !options.labelName) return {};
    const label =
      existing ??
      (await this.getLabelByName(options.labelName!)) ??
      (await this.createLabel(options.labelName!));
    await this.addLabel([await this.findOrThrow(options.messageId)], label.id);
    return { usedFallback: !existing, actualLabelId: label.id };
  }

  async removeThreadLabel(threadId: string, labelId: string) {
    await this.removeThreadLabels(threadId, [labelId]);
  }

  async removeThreadLabels(threadId: string, labelIds: string[]) {
    if (!labelIds.length) return;
    if (labelIds.includes("INBOX")) await this.archiveThread(threadId);
    if (labelIds.includes("UNREAD")) await this.markRead(threadId);
    for (const labelId of labelIds) {
      // The mailbox's own roles and flags are not stored as labels.
      if (labelWhere(labelId).labelIds) {
        await this.removeLabel({ threadId }, labelId);
      }
    }
  }

  // ---- Drafts and sending ------------------------------------------------

  async createDraft(params: {
    to: string;
    from?: string;
    cc?: string;
    bcc?: string;
    subject: string;
    messageHtml: string;
    replyToMessageId?: string;
    forwardedMessageId?: string;
  }) {
    const { replyToMessageId, forwardedMessageId, ...mail } = params;
    const sourceId = replyToMessageId ?? forwardedMessageId;
    const source = sourceId ? await this.findOrThrow(sourceId) : null;
    const forwarded =
      source && !replyToMessageId ? await this.mailbox.getParsed(source) : null;
    const draft = await this.saveDraft({
      ...mail,
      from: await this.senderAddress(),
      attachments: forwarded ? toMailAttachments(forwarded) : undefined,
      ...(source && threadingFor(toParsedMessage(source).headers)),
    });
    return { id: draft.id };
  }

  async draftEmail(
    email: ParsedMessage,
    args: {
      to?: string;
      subject?: string;
      content: string;
      cc?: string;
      bcc?: string;
      attachments?: MailAttachment[];
    },
    userEmail: string,
    executedRule?: { id: string; threadId: string; emailAccountId: string },
  ) {
    if (shouldSkipAutoDraft({ logger: this.logger, source: "imap" })) {
      return { draftId: "" };
    }
    if (executedRule) {
      await handlePreviousDraftDeletion({
        client: this,
        executedRule,
        logger: this.logger,
      });
    }
    const recipients = buildReplyAllRecipients(
      email.headers,
      args.to,
      userEmail,
    );
    const draft = await this.saveDraft({
      ...(await this.replyContent(email, args.content)),
      to: recipients.to,
      cc: formatCcList(mergeAndDedupeRecipients(recipients.cc, args.cc)),
      bcc: formatCcList(mergeAndDedupeRecipients([], args.bcc)),
      subject: args.subject || formatReplySubject(email.headers.subject),
      attachments: args.attachments,
    });
    return { draftId: draft.id };
  }

  async getDraft(draftId: string) {
    const row = await this.findDraft(draftId);
    if (!row) return null;
    const message = withContent(
      toParsedMessage(row),
      toContent(await this.mailbox.getParsed(row)),
    );
    return { ...message, draftVersion: String(row.revision) };
  }

  async getDrafts(options?: { maxResults?: number }) {
    const rows = await this.find(
      inRole("DRAFT"),
      options?.maxResults ?? DEFAULT_PAGE_SIZE,
    );
    return this.withBodies(rows);
  }

  async getDraftReferenceForMessage(messageId: string) {
    const row = await this.findDraft(messageId);
    return row ? { id: row.id, version: String(row.revision) } : null;
  }

  async updateDraft(
    draftId: string,
    params: {
      messageHtml?: string;
      subject?: string;
      to?: string;
      cc?: string;
      bcc?: string;
    },
  ) {
    await this.editDraft(draftId, (mail) => ({
      ...mail,
      to: params.to ?? mail.to,
      cc: params.cc ?? mail.cc,
      bcc: params.bcc ?? mail.bcc,
      subject: params.subject ?? mail.subject,
      ...(params.messageHtml !== undefined && {
        messageHtml: params.messageHtml,
        messageText: undefined,
      }),
    }));
  }

  async deleteDraft(draftId: string, version?: string) {
    const row = await this.findDraft(draftId);
    if (!row || (version && version !== String(row.revision))) return false;
    await this.mailbox.remove(row);
    return true;
  }

  async sendDraft(draftId: string) {
    const draft = await this.findDraft(draftId);
    if (!draft) throw new DraftNotFoundError("This draft no longer exists.");
    const mail = outgoingFromParsed(await this.mailbox.getParsed(draft));
    return this.sendOnce(draftId, () => this.send(mail));
  }

  async addDraftAttachment(
    draftId: string,
    attachment: DraftAttachmentMetadata & { content: Buffer },
  ) {
    let id = "";
    const row = await this.editDraft(draftId, (mail, parsed) => {
      assertDraftAttachmentLimits(
        parsed.attachments,
        attachment.content.length,
      );
      id = attachmentKey(attachment.filename, attachment.content);
      return {
        ...mail,
        attachments: [
          ...(mail.attachments ?? []),
          {
            filename: attachment.filename,
            content: attachment.content,
            contentType: attachment.mimeType,
            cid: attachment.contentId,
            contentDisposition: attachment.disposition,
          },
        ],
      };
    });
    return { ...(await this.draftAttachments(row)), attachmentId: id };
  }

  async removeDraftAttachment(draftId: string, attachmentId: string) {
    const row = await this.editDraft(draftId, (mail, parsed) => ({
      ...mail,
      attachments: toMailAttachments({
        ...parsed,
        attachments: parsed.attachments.filter(
          (part) => attachmentKey(part.filename, part.content) !== attachmentId,
        ),
      }),
    }));
    return this.draftAttachments(row);
  }

  async getDraftAttachments(draftId: string) {
    const row = await this.findDraft(draftId);
    return row ? this.draftAttachments(row) : null;
  }

  async startDraftAttachmentUpload(): Promise<DraftAttachmentUploadStart> {
    // Mail servers have no resumable upload the browser could write to. The
    // upload route sends every file through addDraftAttachment instead.
    throw new SafeError("Attach this file in a single request.");
  }

  async sendEmail(args: {
    to: string;
    cc?: string;
    bcc?: string;
    subject: string;
    messageText: string;
    attachments?: MailAttachment[];
  }) {
    const { messageId } = await this.send({
      ...args,
      from: await this.senderAddress(),
      messageHtml: convertTextToHtmlParagraphs(args.messageText),
    });
    return { messageId };
  }

  async sendEmailWithHtml(body: SendEmailBody) {
    const reply = body.replyToEmail;
    const source = reply?.messageId
      ? await this.findOrThrow(reply.messageId)
      : null;
    const forwarded = reply?.forwardedMessageId
      ? await this.findOrThrow(reply.forwardedMessageId)
      : null;
    const attachments = [
      ...(toMailerAttachments(body.attachments) ?? []),
      ...(forwarded
        ? toMailAttachments(await this.mailbox.getParsed(forwarded))
        : []),
    ];
    const headers = {
      "message-id": reply?.headerMessageId,
      references: reply?.references,
    };
    const threadSource = source ?? forwarded;
    const mail: OutgoingMail = {
      from: await this.senderAddress(),
      to: body.to,
      cc: body.cc,
      bcc: body.bcc,
      replyTo: body.replyTo,
      subject: body.subject,
      messageHtml: body.messageHtml,
      attachments,
      ...(headers["message-id"] || !threadSource
        ? threadingFor(headers)
        : threadingFrom(threadSource)),
    };
    // The composer saves as it goes, so this can be the final text of a draft.
    return source?.folder?.role === "DRAFT"
      ? this.sendOnce(source.id, () => this.send(mail))
      : this.send(mail);
  }

  async replyToEmail(
    email: ParsedMessage,
    content: string,
    options?: {
      replyTo?: string;
      cc?: string;
      bcc?: string;
      attachments?: MailAttachment[];
    },
  ) {
    const { messageId } = await this.send({
      ...(await this.replyContent(email, content)),
      to: email.headers["reply-to"] || email.headers.from,
      cc: options?.cc,
      bcc: options?.bcc,
      replyTo: options?.replyTo,
      subject: formatReplySubject(email.headers.subject),
      attachments: options?.attachments,
    });
    return { messageId };
  }

  async forwardEmail(
    email: ParsedMessage,
    args: { to: string; cc?: string; bcc?: string; content?: string },
  ) {
    const row = await this.findOrThrow(email.id);
    const parsed = await this.mailbox.getParsed(row);
    const message = withContent(toParsedMessage(row), toContent(parsed));
    const { messageId } = await this.send({
      from: await this.senderAddress(),
      to: args.to,
      cc: args.cc,
      bcc: args.bcc,
      subject: forwardEmailSubject(message.headers.subject),
      messageHtml: forwardEmailHtml({ content: args.content ?? "", message }),
      attachments: toMailAttachments(parsed),
      ...threadingFor(message.headers),
    });
    return { messageId };
  }

  async getSignatures(): Promise<EmailSignature[]> {
    for (const message of await this.getSentMessages(5)) {
      const signature =
        message.textHtml && extractSignatureFromHtml(message.textHtml);
      if (signature) {
        return [{ email: this.email, signature, isDefault: true }];
      }
    }
    return [];
  }

  async getSendAsAddresses(): Promise<SendAsAddress[]> {
    return [];
  }

  // ---- Not offered by a plain mailbox ------------------------------------

  // Filters live in our database. New mail is matched against them in
  // utils/imap/sender-filters.ts, as IMAP has no portable server filters.

  async getFiltersList(): Promise<Array<EmailFilter & { createdAt: Date }>> {
    const filters = await prisma.imapFilter.findMany({
      where: {
        mailboxId: this.mailboxId,
        // Deleting a label leaves nothing to do for filters that only set it.
        OR: [{ archive: true }, { labelId: { not: null } }],
      },
      orderBy: { createdAt: "asc" },
    });
    return filters.map(({ id, createdAt, from, labelId, archive }) => ({
      id,
      createdAt,
      criteria: { from },
      action: {
        addLabelIds: labelId ? [labelId] : [],
        removeLabelIds: archive ? ["INBOX"] : [],
      },
    }));
  }

  async createFilter(options: {
    from: string;
    addLabelIds?: string[];
    removeLabelIds?: string[];
  }) {
    const from = canonicalizeEmailAddress(options.from);
    if (!from) throw new SafeError("Invalid sender email address");
    const archive = options.removeLabelIds?.includes("INBOX") ?? false;
    const labelIds = options.addLabelIds ?? [];
    for (const labelId of labelIds.length ? labelIds : [null]) {
      const data = { mailboxId: this.mailboxId, from, labelId, archive };
      // An existing filter keeps the date from which it applies.
      const existing = await prisma.imapFilter.findFirst({ where: data });
      if (!existing) await prisma.imapFilter.create({ data });
    }
    return { status: 200 };
  }

  async createAutoArchiveFilter(options: {
    from: string;
    gmailLabelId?: string;
    labelName?: string;
  }) {
    const { from, gmailLabelId, labelName } = options;
    const label =
      (gmailLabelId ? await this.getLabelById(gmailLabelId) : null) ??
      (labelName
        ? ((await this.getLabelByName(labelName)) ??
          (await this.createLabel(labelName)))
        : null);
    return this.createFilter({
      from,
      addLabelIds: label ? [label.id] : [],
      removeLabelIds: ["INBOX"],
    });
  }

  async deleteFilter(id: string) {
    await prisma.imapFilter.deleteMany({
      where: { id, mailboxId: this.mailboxId },
    });
    return { status: 200 };
  }

  async getForwardingAddresses(): Promise<string[]> {
    return [];
  }

  async getContactPhotos() {
    return {};
  }

  async searchContacts(query: string): Promise<EmailContact[]> {
    return searchMailboxContacts({
      mailboxId: this.mailboxId,
      ownEmail: this.email,
      query,
    });
  }

  // ---- Sync --------------------------------------------------------------

  async watchEmails() {
    return { expirationDate: new Date(Date.now() + WATCH_PERIOD_MS) };
  }

  async unwatchEmails() {
    // The background task stops by itself once the account is disconnected.
  }

  async getMailboxSyncPage(options: {
    after?: Date;
    cursor?: string;
    limit: number;
    includeBodies?: boolean;
  }): Promise<MailboxSyncPage> {
    const current = await this.currentRevision();
    const start = options.cursor
      ? BigInt(decodeMailboxSyncCursor(options.cursor, "imap").revision)
      : current;
    const toCursor = (revision: bigint) =>
      encodeMailboxSyncCursor({
        version: 1,
        provider: "imap",
        revision: String(revision),
      });
    if (start > current) {
      // The account was removed and added again, so old positions mean nothing.
      return {
        cursor: toCursor(current),
        deletedMessageIds: [],
        hasMore: false,
        reset: true,
        upsertedMessages: [],
      };
    }
    const rows = await prisma.imapMessage.findMany({
      where: { mailboxId: this.mailboxId, revision: { gt: start } },
      orderBy: { revision: "asc" },
      take: options.limit,
      include: messageInclude,
    });
    const present = rows.filter((row) => !row.deletedAt);
    return {
      cursor: toCursor(rows.at(-1)?.revision ?? start),
      deletedMessageIds: rows
        .filter((row) => row.deletedAt)
        .map((row) => row.id),
      hasMore: rows.length === options.limit,
      reset: false,
      upsertedMessages: options.includeBodies
        ? await this.withBodies(present)
        : present.map(toParsedMessage),
    };
  }

  async syncLocalMail(
    _request: LocalMailSyncRequest,
  ): Promise<LocalMailSyncResponse> {
    return { status: "unsupported", strategy: this.localMailSyncStrategy };
  }

  // ---- Internals ---------------------------------------------------------

  private scoped(where: Where): Where {
    return { AND: [{ mailboxId: this.mailboxId, deletedAt: null }, where] };
  }

  private find(where: Where, take?: number) {
    return prisma.imapMessage.findMany({
      where: this.scoped(where),
      include: messageInclude,
      orderBy: [{ internalDate: "desc" }, { id: "desc" }],
      take,
    });
  }

  private async findOrThrow(messageId: string) {
    const [row] = await this.find({ id: messageId }, 1);
    if (!row) throw new ImapMessageNotFoundError();
    return row;
  }

  private async findDraft(messageId: string) {
    const [row] = await this.find({ id: messageId, ...inRole("DRAFT") }, 1);
    return row ?? null;
  }

  private async exists(where: Where) {
    const row = await prisma.imapMessage.findFirst({
      where: this.scoped(where),
      select: { id: true },
    });
    return Boolean(row);
  }

  private async threadRows(threadId: string, where: Where = {}) {
    return (await this.find({ AND: [{ threadId }, where] })).reverse();
  }

  private async page(
    where: Where,
    options: { maxResults?: number; pageToken?: string },
  ) {
    const take = options.maxResults ?? DEFAULT_PAGE_SIZE;
    const rows = await prisma.imapMessage.findMany({
      where: this.scoped(where),
      include: messageInclude,
      orderBy: [{ internalDate: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(options.pageToken && { cursor: { id: options.pageToken }, skip: 1 }),
    });
    const page = rows.slice(0, take);
    return {
      rows: page,
      nextPageToken: rows.length > take ? page.at(-1)?.id : undefined,
    };
  }

  /**
   * Loads one page of a search that also covers message bodies. The page token
   * records whether the first page did, so that all pages agree.
   */
  private async withBodyMatches<T extends { nextPageToken?: string }>(
    buildWhere: (matchBody?: MatchBody) => Where,
    { pageToken }: { pageToken?: string },
    loadPage: (where: Where, pageToken?: string) => Promise<T>,
  ): Promise<T> {
    const isBodyPage = pageToken?.startsWith(BODY_PAGE_PREFIX) ?? false;
    if (pageToken && !isBodyPage) return loadPage(buildWhere(), pageToken);

    const result = await searchBodies({
      mailboxId: this.mailboxId,
      settings: this.mailbox.settings.imap,
      buildWhere,
      isLaterPage: isBodyPage,
      logger: this.logger,
    });
    // Going on without them would silently skip results.
    if (!result) {
      throw new SafeError(
        "The mail server is too slow to continue this search. Please search again.",
      );
    }
    const page = await loadPage(
      buildWhere((term) => result.matches.get(term)),
      pageToken?.slice(BODY_PAGE_PREFIX.length),
    );
    return page.nextPageToken && result.matches.size
      ? { ...page, nextPageToken: BODY_PAGE_PREFIX + page.nextPageToken }
      : page;
  }

  private async messagePage(
    where: Where,
    options: { maxResults?: number; pageToken?: string },
  ) {
    const { rows, nextPageToken } = await this.page(where, options);
    return { messages: await this.withBodies(rows), nextPageToken };
  }

  private async threadPage(
    where: Where,
    options: {
      maxResults?: number;
      pageToken?: string;
      messageFormat?: "full" | "metadata";
      filterThreadsBeforeHydration?: (
        candidates: Array<{ id: string; historyId?: string }>,
      ) => Promise<Set<string>>;
    },
  ): Promise<{ threads: EmailThread[]; nextPageToken?: string }> {
    const take = options.maxResults ?? DEFAULT_PAGE_SIZE;
    const after = parseThreadPageToken(options.pageToken);
    const groups = await prisma.imapMessage.groupBy({
      by: ["threadId"],
      where: this.scoped(where),
      _max: { internalDate: true, revision: true },
      orderBy: [{ _max: { internalDate: "desc" } }, { threadId: "asc" }],
      // By position, archiving a conversation from the first page would make
      // the next page skip one.
      ...(after && {
        having: {
          OR: [
            { internalDate: { _max: { lt: after.date } } },
            {
              AND: [
                { internalDate: { _max: { equals: after.date } } },
                { threadId: { gt: after.threadId } },
              ],
            },
          ],
        },
      }),
      take: take + 1,
    });
    const page = groups.slice(0, take);
    const last = page.at(-1);
    const wanted = await options.filterThreadsBeforeHydration?.(
      page.map((group) => ({
        id: group.threadId,
        historyId: String(group._max.revision ?? ""),
      })),
    );
    const ids = page
      .map((group) => group.threadId)
      .filter((id) => !wanted || wanted.has(id));
    const rows = (await this.find({ threadId: { in: ids } })).reverse();
    const messages =
      options.messageFormat === "metadata"
        ? rows.map(toParsedMessage)
        : await this.withBodies(rows);
    return {
      threads: ids.map((id) =>
        toThread(
          id,
          messages.filter((message) => message.threadId === id),
        ),
      ),
      nextPageToken:
        last?._max.internalDate && groups.length > take
          ? `${last._max.internalDate.getTime()}_${last.threadId}`
          : undefined,
    };
  }

  private async withBodies(rows: IndexedMessage[], skipLarge = true) {
    const sources = await this.mailbox.getSources(
      selectBodiesToLoad(rows, skipLarge),
    );
    return Promise.all(
      rows.map(async (row) => {
        const message = toParsedMessage(row);
        const source = sources.get(row.id);
        return source
          ? withContent(message, toContent(await parseSource(source)))
          : message;
      }),
    );
  }

  private async attachmentContent(messageId: string, attachmentId: string) {
    const mail = await this.mailbox.getParsed(
      await this.findOrThrow(messageId),
    );
    const part = mail.attachments[Number(attachmentId)];
    if (!part) throw new ImapMessageNotFoundError();
    return part.content;
  }

  private async moveToRole(rows: IndexedMessage[], role: OutlookSystemFolder) {
    if (!rows.length) return;
    await this.mailbox.move(
      rows,
      await this.mailbox.getOrCreateRoleFolder(role),
    );
  }

  private async restore(rows: IndexedMessage[]) {
    const own = rows.filter(
      (row) => extractEmailAddress(row.from).toLowerCase() === this.email,
    );
    await this.moveToRole(own, "SENT");
    await this.moveToRole(
      rows.filter((row) => !own.includes(row)),
      "INBOX",
    );
  }

  private folderRows() {
    return prisma.imapFolder.findMany({
      where: { mailboxId: this.mailboxId },
      orderBy: { path: "asc" },
    });
  }

  private async folderOrThrow(folderId: string): Promise<ImapFolder> {
    const folder = await this.findFolder(folderId);
    if (!folder) throw new SafeError("This folder no longer exists.");
    return folder;
  }

  private findFolder(folderId: string) {
    return prisma.imapFolder.findFirst({
      where: { id: folderId, mailboxId: this.mailboxId },
    });
  }

  private async folderCountMap() {
    const groups = await prisma.imapMessage.groupBy({
      by: ["folderId", "seen"],
      where: this.scoped({}),
      _count: true,
    });
    const counts = new Map<string, { total: number; unread: number }>();
    for (const { folderId, seen, _count } of groups) {
      if (!folderId) continue;
      const count = counts.get(folderId) ?? { total: 0, unread: 0 };
      count.total += _count;
      if (!seen) count.unread += _count;
      counts.set(folderId, count);
    }
    return counts;
  }

  private async getSystemLabel(id: string): Promise<EmailLabel> {
    const condition =
      id === "UNREAD"
        ? Prisma.sql`NOT message."seen"`
        : id === "STARRED"
          ? Prisma.sql`message."flagged"`
          : Prisma.sql`folder."role" = ${id}`;
    const [{ count }] = await prisma.$queryRaw<{ count: bigint }[]>`
      SELECT COUNT(DISTINCT message."threadId") AS "count"
      FROM "ImapMessage" message
      LEFT JOIN "ImapFolder" folder ON folder."id" = message."folderId"
      WHERE message."mailboxId" = ${this.mailboxId}
        AND message."deletedAt" IS NULL
        AND ${condition}
    `;
    return { id, name: id, type: "system", threadsTotal: Number(count) };
  }

  private async labelIndex() {
    const labels = await prisma.imapLabel.findMany({
      where: { mailboxId: this.mailboxId },
      select: { id: true, name: true },
    });
    const ids = new Map(labels.map(({ id, name }) => [name.toLowerCase(), id]));
    return (name: string) => ids.get(name.toLowerCase());
  }

  // Both change the stored list in place, so labels that rules apply at the
  // same moment do not overwrite each other.
  private async addLabel(rows: IndexedMessage[], labelId: string) {
    await prisma.imapMessage.updateMany({
      where: {
        id: { in: rows.map((row) => row.id) },
        NOT: { labelIds: { has: labelId } },
      },
      data: { labelIds: { push: labelId } },
    });
  }

  private async removeLabel(where: Where, labelId: string) {
    const rows = await this.find({ AND: [where, labelWhere(labelId)] });
    if (!rows.length) return;
    const ids = rows.map((row) => row.id);
    await prisma.$executeRaw`
      UPDATE "ImapMessage"
      SET "labelIds" = array_remove("labelIds", ${labelId})
      WHERE "id" = ANY(${ids})
    `;
  }

  private async currentRevision() {
    const mailbox = await prisma.imapMailbox.findUnique({
      where: { emailAccountId: this.mailboxId },
      select: { revision: true },
    });
    return mailbox?.revision ?? BigInt(0);
  }

  private async senderAddress() {
    const account = await prisma.emailAccount.findUnique({
      where: { id: this.mailboxId },
      select: { name: true, user: { select: { name: true } } },
    });
    return formatSender(account?.name ?? account?.user.name, this.email);
  }

  private async replyContent(email: ParsedMessage, content: string) {
    return {
      from: await this.senderAddress(),
      messageHtml: createReplyContent({
        textContent: content,
        htmlContent: renderReplyBodyHtml(content),
        message: email,
      }).html,
      messageText: buildReplyMessageText({
        textContent: content,
        message: email,
      }),
      ...threadingFor(email.headers),
    };
  }

  private async saveDraft(mail: OutgoingMail) {
    return this.mailbox.append("DRAFT", await buildOutgoingMail(mail), [
      "\\Draft",
      "\\Seen",
    ]);
  }

  private async editDraft(
    draftId: string,
    edit: (mail: OutgoingMail, parsed: ParsedMail) => OutgoingMail,
  ) {
    try {
      if (!(await this.findDraft(draftId)))
        throw new ImapMessageNotFoundError();
      await this.mailbox.editDraft(draftId, (parsed) =>
        buildOutgoingMail(edit(outgoingFromParsed(parsed), parsed)),
      );
      return await this.findOrThrow(draftId);
    } catch (error) {
      if (!(error instanceof ImapMessageNotFoundError)) throw error;
      throw new DraftNotFoundError("Could not find this draft to update.");
    }
  }

  private async draftAttachments(
    row: IndexedMessage,
  ): Promise<DraftAttachmentsResult> {
    const mail = await this.mailbox.getParsed(row);
    return {
      messageId: row.id,
      attachments: mail.attachments.map((part, index) => ({
        id: attachmentKey(part.filename, part.content),
        filename: part.filename ?? "",
        mimeType: part.contentType,
        size: part.size,
        disposition:
          part.contentDisposition === "inline" ? "inline" : "attachment",
        contentId: part.cid,
        messageId: row.id,
        providerAttachmentId: String(index),
      })),
    };
  }

  /**
   * Sends a draft at most once and then removes it. The claim is only given
   * back when the mail certainly did not go out.
   */
  private async sendOnce<T extends { messageId: string; threadId: string }>(
    draftId: string,
    send: () => Promise<T>,
  ): Promise<T> {
    const claim = await prisma.emailSendOperation
      .create({
        data: {
          emailAccountId: this.mailboxId,
          clientMutationId: `imap-draft:${draftId}`,
          payloadHash: "",
        },
        select: { id: true },
      })
      .catch((error) => {
        if (!isDuplicateError(error)) throw error;
        throw new SafeError(
          "This draft is being sent or was already sent. Check your sent mail.",
          409,
        );
      });

    let sent: T;
    try {
      sent = await send();
    } catch (error) {
      const isUncertain = error instanceof UncertainDeliveryError;
      await (isUncertain
        ? prisma.emailSendOperation.update({
            where: claim,
            data: { status: EmailSendOperationStatus.UNCERTAIN },
          })
        : prisma.emailSendOperation.delete({ where: claim }));
      throw error;
    }

    // The mail is out. An error from here on would invite sending it again.
    try {
      await prisma.emailSendOperation.update({
        where: claim,
        data: { status: EmailSendOperationStatus.SENT },
      });
      // Read again, as saving it meanwhile gave it another place.
      const draft = await this.findDraft(draftId);
      if (draft) await this.mailbox.remove(draft);
    } catch (error) {
      this.logger.error("Sent a draft but could not remove it", {
        draftId,
        error,
      });
    }
    return sent;
  }

  private async send(mail: OutgoingMail) {
    const raw = await buildOutgoingMail(mail);
    const { rejectedRecipients } = await sendRawMail(
      this.mailbox.settings.smtp,
      raw,
      mail,
    );
    if (rejectedRecipients) {
      this.logger.warn("The mail server refused some recipients", {
        rejectedRecipients,
      });
    }
    try {
      const sent = await this.mailbox.append("SENT", raw, ["\\Seen"]);
      return { messageId: sent.id, threadId: sent.threadId };
    } catch (error) {
      // The mail is out. Failing here would invite sending it a second time.
      this.logger.error("Sent mail but could not save the sent copy", {
        error,
      });
      return { messageId: "", threadId: "" };
    }
  }
}

/** Newest first, until loading more would take too much memory at once. */
function selectBodiesToLoad(rows: IndexedMessage[], skipLarge: boolean) {
  const newestFirst = [...rows].sort(
    (a, b) => b.internalDate.getTime() - a.internalDate.getTime(),
  );
  const selected: IndexedMessage[] = [];
  let bytes = 0;
  for (const row of newestFirst) {
    if (skipLarge && row.size > MAX_LIST_BODY_BYTES) continue;
    if (selected.length === MAX_LOADED_BODIES) break;
    // The newest always loads: it is the one being read.
    if (selected.length && bytes + row.size > MAX_LOADED_BYTES) break;
    selected.push(row);
    bytes += row.size;
  }
  return selected;
}

function parseThreadPageToken(token: string | undefined) {
  const match = token?.match(/^(\d+)_(.+)$/);
  return match && { date: new Date(Number(match[1])), threadId: match[2] };
}

function searchScope(options: {
  includeSpamTrash?: boolean;
  folder?: "spam" | "trash";
}): Where {
  if (options.folder)
    return inRole(options.folder === "spam" ? "SPAM" : "TRASH");
  return options.includeSpamTrash ? {} : notInRole("TRASH", "SPAM");
}

// A draft already names the message it answers. Anything else is answered.
function threadingFrom(row: IndexedMessage) {
  const { headers } = toParsedMessage(row);
  if (row.folder?.role !== "DRAFT") return threadingFor(headers);
  return {
    inReplyTo: headers["in-reply-to"],
    references: headers.references,
  };
}

// Some systems write å as a plain a followed by a ring.
function normalizeFolderName(name: string) {
  return name.trim().normalize("NFC").toLowerCase();
}

function onlyInRole(rows: IndexedMessage[], role: OutlookSystemFolder) {
  return rows.filter((row) => row.folder?.role === role);
}

function toThread(id: string, messages: ParsedMessage[]): EmailThread {
  return {
    id,
    messages,
    snippet: messages.at(-1)?.snippet ?? "",
    historyId: messages
      .map((message) => message.historyId)
      .filter(isDefined)
      .reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a), "0"),
  };
}

function toEmailLabel(label: {
  id: string;
  name: string;
  backgroundColor: string | null;
  textColor: string | null;
}): EmailLabel {
  return {
    id: label.id,
    name: label.name,
    type: "user",
    color: {
      backgroundColor: label.backgroundColor,
      textColor: label.textColor,
    },
  };
}

function attachmentKey(filename: string | undefined, content: Buffer) {
  return createHash("sha256")
    .update(filename ?? "")
    .update(content)
    .digest("hex")
    .slice(0, 32);
}
