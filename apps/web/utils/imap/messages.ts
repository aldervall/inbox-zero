import type { Prisma } from "@/generated/prisma/client";
import { getSearchTermForSender } from "@/utils/email";
import type { ProviderMailboxSearch } from "@/utils/email/types";
import type { OutlookSystemFolder } from "@/utils/outlook/folders";
import type { ThreadsQuery } from "@/utils/threads/validation";
import {
  parseBooleanSearchValue,
  parseSearchToken,
  tokenizeSearchQuery,
} from "@/utils/tokenize-search-query";
import type { ParsedMessage } from "@/utils/types";

export const messageInclude = {
  folder: true,
} satisfies Prisma.ImapMessageInclude;

export type IndexedMessage = Prisma.ImapMessageGetPayload<{
  include: typeof messageInclude;
}>;

type Where = Prisma.ImapMessageWhereInput;

/**
 * Looks up which messages hold a word in their body. "anything" drops the
 * condition, to find the messages for which only the body has to be checked.
 */
export type MatchBody = (term: string) => string[] | "anything" | undefined;

/** Shares the code every "message is gone" check in the app already handles. */
export class ImapMessageNotFoundError extends Error {
  readonly code = "ErrorItemNotFound";

  constructor() {
    super("The message was not found in the store");
    this.name = "ImapMessageNotFoundError";
  }
}

export function toParsedMessage(row: IndexedMessage): ParsedMessage {
  const role = row.folder?.role as OutlookSystemFolder | null | undefined;
  return {
    id: row.id,
    threadId: row.threadId,
    historyId: String(row.revision),
    internalDate: String(row.internalDate.getTime()),
    date: row.internalDate.toISOString(),
    subject: row.subject,
    snippet: row.snippet,
    labelIds: [
      ...(role ? [role] : []),
      ...(row.draft && role !== "DRAFT" ? ["DRAFT"] : []),
      ...(row.seen ? [] : ["UNREAD"]),
      ...(row.flagged ? ["STARRED"] : []),
      ...row.labelIds,
    ],
    parentFolderId: row.folderId ?? undefined,
    parentFolderType: role ?? null,
    hasAttachment: row.hasAttachment,
    inline: [],
    headers: {
      subject: row.subject,
      from: row.from,
      to: row.to,
      cc: row.cc ?? undefined,
      bcc: row.bcc ?? undefined,
      date: row.dateHeader ?? row.internalDate.toISOString(),
      "message-id": row.rfc822MessageId ?? undefined,
      "in-reply-to": row.inReplyTo ?? undefined,
      references: row.references.join(" ") || undefined,
      "reply-to": row.replyTo ?? undefined,
      "list-unsubscribe": row.listUnsubscribe ?? undefined,
      "list-unsubscribe-post": row.listUnsubscribePost ?? undefined,
    },
  };
}

export const inRole = (...roles: OutlookSystemFolder[]): Where => ({
  folder: { role: { in: roles } },
});

export const notInRole = (...roles: OutlookSystemFolder[]): Where => ({
  NOT: { folder: { role: { in: roles } } },
});

/** Matches one address, or every address of a domain given as "@domain". */
export function addressIs(field: "from" | "to" | "cc", value: string): Where {
  const address = value.trim().toLowerCase();
  const suffix = address.startsWith("@");
  const contains = (text: string): Where => ({
    [field]: { contains: escapeLike(text), mode: "insensitive" },
  });
  // Headers hold either a bare address or `"Name" <address>`.
  if (suffix) {
    return {
      OR: [
        contains(`${address}>`),
        { [field]: { endsWith: escapeLike(address), mode: "insensitive" } },
        contains(`${address},`),
      ],
    };
  }
  return {
    OR: [
      contains(`<${address}>`),
      // Compiles to ILIKE, so it needs escaping as well.
      { [field]: { equals: escapeLike(address), mode: "insensitive" } },
      {
        [field]: { startsWith: escapeLike(`${address},`), mode: "insensitive" },
      },
      contains(` ${address},`),
      { [field]: { endsWith: escapeLike(` ${address}`), mode: "insensitive" } },
    ],
  };
}

export function sentTo(value: string): Where {
  return { OR: [addressIs("to", value), addressIs("cc", value)] };
}

/** The sender's address, or their company domain unless it is a public one. */
export function senderOrDomain(from: string) {
  const term = getSearchTermForSender(from);
  return term.includes("@") ? term : `@${term}`;
}

export function labelWhere(labelId: string): Where {
  switch (labelId) {
    case "UNREAD":
      return { seen: false };
    case "STARRED":
      return { flagged: true };
    case "INBOX":
    case "SENT":
    case "DRAFT":
    case "ARCHIVE":
    case "TRASH":
    case "SPAM":
      return inRole(labelId);
    default:
      return { labelIds: { has: labelId } };
  }
}

export function threadsWhere(
  query: ThreadsQuery | undefined,
  labelIdByName: (name: string) => string | undefined,
  matchBody?: MatchBody,
): Where {
  if (!query) return notInRole("TRASH", "SPAM");
  const and: Where[] = [];
  if (query.folderId) and.push({ folderId: query.folderId });
  else and.push(typeWhere(query.type));
  if (query.q) and.push(searchWhere(query.q, labelIdByName, matchBody));
  if (query.fromEmail) and.push(addressIs("from", query.fromEmail));
  if (query.toEmail) and.push(sentTo(query.toEmail));
  if (query.labelId) and.push(labelWhere(query.labelId));
  for (const id of query.labelIds ?? []) and.push(labelWhere(id));
  if (query.anyLabelIds?.length) {
    and.push({ OR: query.anyLabelIds.map(labelWhere) });
  }
  for (const name of query.excludeLabelNames ?? []) {
    const id = labelIdByName(name);
    if (id) and.push({ NOT: labelWhere(id) });
  }
  if (query.after) and.push({ internalDate: { gte: query.after } });
  if (query.before) and.push({ internalDate: { lt: query.before } });
  if (query.isUnread) and.push({ seen: false });
  if (query.anyOf?.length) {
    and.push({
      OR: query.anyOf.map((leaf) => {
        if (leaf.labelId) return labelWhere(leaf.labelId);
        if (leaf.fromEmail) return addressIs("from", leaf.fromEmail);
        if (leaf.toEmail) return sentTo(leaf.toEmail);
        if (leaf.isUnread) return { seen: false };
        if (leaf.before) return { internalDate: { lt: leaf.before } };
        // Focused and Other do not exist here, so nothing is excluded by them.
        return {};
      }),
    });
  }
  return { AND: and };
}

export function mailboxSearchWhere(
  search: ProviderMailboxSearch,
  matchBody?: MatchBody,
): Where {
  const and: Where[] = [];
  switch (search.mailbox) {
    case "all":
      and.push(notInRole("TRASH", "SPAM"));
      break;
    case "starred":
      and.push({ flagged: true }, notInRole("TRASH", "SPAM"));
      break;
    default:
      and.push(typeWhere(search.mailbox));
  }
  if (search.text) {
    const { field, value } = search.text as { field: string; value: string };
    and.push(
      field === "subject"
        ? fieldWhere(field, value)
        : textWhere(value, matchBody),
    );
  }
  if (search.read !== undefined) and.push({ seen: search.read });
  if (search.starred !== undefined) and.push({ flagged: search.starred });
  if (search.hasAttachment !== undefined) {
    and.push({ hasAttachment: search.hasAttachment });
  }
  for (const role of search.excludedRoles ?? []) {
    and.push({
      NOT: labelWhere(role === "draft" ? "DRAFT" : role.toUpperCase()),
    });
  }
  return { AND: and };
}

/** Understands the search operators people know from Gmail and Outlook. */
export function searchWhere(
  query: string,
  labelIdByName: (name: string) => string | undefined,
  matchBody?: MatchBody,
): Where {
  const and: Where[] = [];
  for (const token of tokenizeSearchQuery(query)) {
    const { excluded, operator, value } = parseSearchToken(token);
    if (!value) continue;
    const where =
      operatorWhere(operator, value, labelIdByName) ??
      textWhere(
        operator ? token.replace(/^-/, "") : value,
        excluded ? undefined : matchBody,
      );
    and.push(excluded ? { NOT: where } : where);
  }
  return { AND: and };
}

function operatorWhere(
  operator: string | null,
  value: string,
  labelIdByName: (name: string) => string | undefined,
): Where | null {
  switch (operator) {
    case "from":
    case "to":
    case "cc":
    case "subject":
      return fieldWhere(operator, value);
    case "is":
    case "isread": {
      if (operator === "isread") {
        const read = parseBooleanSearchValue(value);
        return read === undefined ? null : { seen: read };
      }
      if (value === "unread") return { seen: false };
      if (value === "read") return { seen: true };
      if (value === "starred" || value === "flagged") return { flagged: true };
      return null;
    }
    case "has":
      return value.startsWith("attachment") ? { hasAttachment: true } : null;
    case "hasattachment":
    case "hasattachments": {
      const has = parseBooleanSearchValue(value);
      return has === undefined ? null : { hasAttachment: has };
    }
    case "in":
      return value === "anywhere" ? {} : typeWhere(value);
    case "label":
    case "category": {
      const id = labelIdByName(value);
      // An unknown label matches nothing rather than everything.
      return id ? labelWhere(id) : { id: { in: [] } };
    }
    case "after":
    case "before": {
      const date = new Date(value.replaceAll("/", "-"));
      if (Number.isNaN(date.getTime())) return null;
      return {
        internalDate: operator === "after" ? { gte: date } : { lt: date },
      };
    }
    default:
      return null;
  }
}

function typeWhere(type: string | null | undefined): Where {
  switch (type) {
    case "inbox":
      return inRole("INBOX");
    case "sent":
      return inRole("SENT");
    case "draft":
    case "drafts":
      return inRole("DRAFT");
    case "archive":
      return inRole("ARCHIVE");
    case "trash":
    case "deleted":
      return inRole("TRASH");
    case "spam":
    case "junk":
      return inRole("SPAM");
    case "starred":
      return { flagged: true, ...notInRole("TRASH", "SPAM") };
    case "unread":
      return { seen: false, ...notInRole("TRASH", "SPAM") };
    default:
      return notInRole("TRASH", "SPAM");
  }
}

function fieldWhere(field: string, value: string): Where {
  const contains = {
    contains: escapeLike(value),
    mode: "insensitive" as const,
  };
  switch (field) {
    case "from":
      return { from: contains };
    case "to":
      return { OR: [{ to: contains }, { cc: contains }, { bcc: contains }] };
    case "cc":
      return { cc: contains };
    case "subject":
      return { subject: contains };
    default:
      return textWhere(value);
  }
}

function textWhere(value: string, matchBody?: MatchBody): Where {
  const inBody = matchBody?.(value);
  if (inBody === "anything") return {};
  const contains = {
    contains: escapeLike(value),
    mode: "insensitive" as const,
  };
  return {
    OR: [
      { subject: contains },
      { from: contains },
      { to: contains },
      { cc: contains },
      { snippet: contains },
      ...(inBody?.length ? [{ id: { in: inBody } }] : []),
    ],
  };
}

// Prisma passes LIKE wildcards through, so "50%" would match far too much.
export function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}
