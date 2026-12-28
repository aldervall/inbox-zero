import type { MessageStructureObject } from "imapflow";
import { type AddressObject, type ParsedMail, simpleParser } from "mailparser";
import { convertEmailHtmlToText } from "@/utils/mail";
import type { Attachment, ParsedMessage } from "@/utils/types";

const SNIPPET_LENGTH = 200;

export type ParsedContent = {
  textPlain?: string;
  textHtml?: string;
  calendarContent?: string;
  attachments: Attachment[];
  inline: Attachment[];
};

export function parseSource(source: Buffer): Promise<ParsedMail> {
  // Inline images stay separate attachments instead of being pasted into the
  // HTML as data URLs, matching how other providers return them.
  return simpleParser(source, { skipImageLinks: true });
}

export function toContent(mail: ParsedMail): ParsedContent {
  const attachments: Attachment[] = [];
  const inline: Attachment[] = [];
  mail.attachments.forEach((part, index) => {
    const isInline = part.related || part.contentDisposition === "inline";
    const attachment: Attachment = {
      attachmentId: String(index),
      filename: part.filename ?? defaultFilename(part.contentType, index),
      mimeType: part.contentType,
      size: part.size,
      headers: {
        "content-type": part.contentType,
        "content-description": "",
        "content-transfer-encoding": "",
        "content-id": part.contentId ?? "",
        "content-disposition": part.contentDisposition,
      } as Attachment["headers"],
    };
    if (isInline && part.contentId) inline.push(attachment);
    else attachments.push(attachment);
  });
  const calendar = mail.attachments.find(
    (part) => part.contentType === "text/calendar",
  );
  return {
    textPlain: mail.text || undefined,
    textHtml: mail.html || undefined,
    calendarContent: calendar?.content.toString("utf8"),
    attachments,
    inline,
  };
}

export function formatAddresses(
  value: AddressObject | AddressObject[] | undefined,
): string {
  const objects = value ? [value].flat() : [];
  return objects
    .flatMap((object) => object.value)
    .flatMap((entry) => entry.group ?? [entry])
    .filter((entry) => entry.address)
    .map(({ name, address }) =>
      name
        ? `"${name.replace(/["\\]/g, "\\$&")}" <${address}>`
        : (address as string),
    )
    .join(", ");
}

export function headerText(mail: ParsedMail, name: string): string | null {
  const line = mail.headerLines.find((header) => header.key === name)?.line;
  if (!line) return null;
  const value = line
    .slice(line.indexOf(":") + 1)
    .replace(/\r?\n[ \t]+/g, " ")
    .trim();
  return value || null;
}

export type PreviewPart = {
  part: string;
  contentType: string;
  charset?: string;
  encoding?: string;
};

/** The body part a preview is read from: plain text if present, else HTML. */
export function findPreviewPart(
  structure: MessageStructureObject | undefined,
): PreviewPart | null {
  const parts = flattenStructure(structure).filter(
    (node) => node.disposition !== "attachment",
  );
  const node =
    parts.find((part) => part.type === "text/plain") ??
    parts.find((part) => part.type === "text/html");
  if (!node) return null;
  return {
    // A message without parts has a single body, which IMAP numbers 1.
    part: node.part ?? "1",
    contentType: node.type,
    charset: node.parameters?.charset,
    encoding: node.encoding,
  };
}

export function structureHasAttachment(
  structure: MessageStructureObject | undefined,
): boolean {
  return flattenStructure(structure).some(
    (node) =>
      node.disposition === "attachment" ||
      (!!node.dispositionParameters?.filename && !node.id),
  );
}

export async function previewText(
  part: PreviewPart,
  chunk: Buffer,
): Promise<string> {
  const charset = part.charset?.replace(/[^\w.:-]/g, "") || "utf-8";
  const encoding = part.encoding?.replace(/[^\w-]/g, "") || "7bit";
  const mail = await simpleParser(
    Buffer.concat([
      Buffer.from(
        `Content-Type: ${part.contentType}; charset="${charset}"\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n`,
      ),
      chunk,
    ]),
  );
  const text = mail.html
    ? convertEmailHtmlToText({ htmlText: mail.html })
    : (mail.text ?? "");
  return toSnippet(text);
}

export function toSnippet(text: string) {
  return text
    .replace(/\uFFFD+$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, SNIPPET_LENGTH);
}

export function withContent(
  message: ParsedMessage,
  content: ParsedContent,
): ParsedMessage {
  return {
    ...message,
    ...content,
    hasAttachment: content.attachments.length > 0,
    isMeetingInvitation: !!content.calendarContent,
  };
}

function flattenStructure(
  node: MessageStructureObject | undefined,
): MessageStructureObject[] {
  if (!node) return [];
  // A forwarded message is an attachment here, not part of this body.
  if (node.type === "message/rfc822") return [node];
  return [node, ...(node.childNodes ?? []).flatMap(flattenStructure)];
}

function defaultFilename(contentType: string, index: number) {
  return contentType === "text/calendar"
    ? "invite.ics"
    : `attachment-${index + 1}`;
}
