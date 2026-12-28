import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { ParsedMail } from "mailparser";
import nodemailer from "nodemailer";
import type Mail from "nodemailer/lib/mailer";
import { extractEmailAddress, extractEmailAddresses } from "@/utils/email";
import { buildThreadingHeaders } from "@/utils/email/threading";
import { SafeError } from "@/utils/error";
import {
  buildMailMessage,
  stripHtmlTagsForPlainText,
} from "@/utils/gmail/mail";
import { formatAddresses, headerText } from "@/utils/imap/parse";
import {
  convertOutgoingEmailHtmlToText,
  ensureEmailSendingEnabled,
} from "@/utils/mail";

const IMPLICIT_TLS_PORT = 465;
const REFUSAL_CODES = new Set(["EAUTH", "EENVELOPE", "EMESSAGE"]);

/** The connection broke while sending, so the mail may or may not be out. */
export class UncertainDeliveryError extends SafeError {
  constructor(options: { cause: unknown }) {
    super(
      "The mail server did not confirm that it accepted this email. Check with the recipient before sending it again.",
    );
    this.name = "UncertainDeliveryError";
    this.cause = options.cause;
  }
}

export type SmtpSettings = {
  host: string;
  port: number;
  username: string;
  password: string;
  /** Tests only: talk to a local capture server without TLS or login. */
  allowInsecure?: boolean;
};

export type OutgoingMail = {
  from: string;
  to?: string;
  cc?: string;
  bcc?: string;
  replyTo?: string;
  subject: string;
  messageHtml: string;
  messageText?: string;
  attachments?: Mail.Attachment[];
  inReplyTo?: string;
  references?: string;
};

/** Builds the message as it is stored: Bcc is kept, and removed on sending. */
export function buildOutgoingMail(mail: OutgoingMail): Promise<Buffer> {
  const domain = extractEmailAddress(mail.from).split("@")[1] || "localhost";
  return buildMailMessage({
    messageId: `<${randomUUID()}@${domain}>`,
    from: mail.from,
    to: mail.to,
    cc: mail.cc,
    bcc: mail.bcc,
    replyTo: mail.replyTo,
    subject: mail.subject,
    text: mail.messageText ?? htmlToText(mail.messageHtml),
    html: mail.messageHtml,
    attachments: mail.attachments,
    ...(mail.inReplyTo && {
      inReplyTo: mail.inReplyTo,
      references: mail.references ?? mail.inReplyTo,
    }),
  });
}

export function threadingFor(message: {
  "message-id"?: string;
  references?: string;
}) {
  const { inReplyTo, references } = buildThreadingHeaders({
    headerMessageId: message["message-id"] ?? "",
    references: message.references,
  });
  return inReplyTo ? { inReplyTo, references } : {};
}

/** The parts of an existing draft needed to build its next version. */
export function outgoingFromParsed(mail: ParsedMail): OutgoingMail {
  return {
    from: formatAddresses(mail.from),
    to: formatAddresses(mail.to),
    cc: formatAddresses(mail.cc),
    bcc: formatAddresses(mail.bcc),
    replyTo: formatAddresses(mail.replyTo) || undefined,
    subject: mail.subject ?? "",
    messageHtml: mail.html || mail.textAsHtml || "",
    messageText: mail.html ? undefined : mail.text,
    attachments: toMailAttachments(mail),
    inReplyTo: headerText(mail, "in-reply-to") ?? undefined,
    references: headerText(mail, "references") ?? undefined,
  };
}

export function toMailAttachments(mail: ParsedMail): Mail.Attachment[] {
  return mail.attachments.map((part) => ({
    filename: part.filename,
    content: part.content,
    contentType: part.contentType,
    cid: part.cid,
    contentDisposition:
      part.contentDisposition === "inline" ? "inline" : "attachment",
  }));
}

/**
 * Resolves once the server accepted the mail for at least one recipient, with
 * the number of recipients it refused.
 */
export async function sendRawMail(
  settings: SmtpSettings,
  raw: Buffer,
  recipients: Pick<OutgoingMail, "from" | "to" | "cc" | "bcc">,
) {
  ensureEmailSendingEnabled();
  const to = [recipients.to, recipients.cc, recipients.bcc].flatMap((list) =>
    list ? extractEmailAddresses(list) : [],
  );
  if (!to.length) throw new SafeError("Recipient address is required");

  const secure = settings.port === IMPLICIT_TLS_PORT;
  const transport = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    ...(settings.allowInsecure
      ? { secure: false, ignoreTLS: true }
      : {
          secure,
          // Never send a password over an unencrypted connection.
          requireTLS: !secure,
          auth: { user: settings.username, pass: settings.password },
        }),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
  let isTransmitting = false;
  // Only read once the server is ready for the message itself.
  const message = Readable.from(
    (function* () {
      isTransmitting = true;
      yield withoutBcc(raw);
    })(),
  );
  try {
    const { rejected } = await transport.sendMail({
      envelope: {
        from: extractEmailAddress(recipients.from),
        to: [...new Set(to.map((address) => address.toLowerCase()))],
      },
      raw: message,
    });
    return { rejectedRecipients: rejected?.length ?? 0 };
  } catch (error) {
    if (!isTransmitting || isRefusal(error)) throw error;
    throw new UncertainDeliveryError({ cause: error });
  } finally {
    message.destroy();
    transport.close();
  }
}

export function withoutBcc(raw: Buffer): Buffer {
  const end = raw.indexOf("\r\n\r\n");
  if (end === -1) return raw;
  // latin1 maps every byte to one character, so nothing is altered.
  const headers = raw
    .subarray(0, end + 2)
    .toString("latin1")
    .replace(/^bcc:.*\r\n(?:[ \t].*\r\n)*/gim, "");
  return Buffer.concat([Buffer.from(headers, "latin1"), raw.subarray(end + 2)]);
}

function isRefusal(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    REFUSAL_CODES.has(String(error.code))
  );
}

function htmlToText(html: string) {
  try {
    return convertOutgoingEmailHtmlToText(html);
  } catch {
    return stripHtmlTagsForPlainText(html).trim();
  }
}
