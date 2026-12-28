import type { ImapSettings } from "@/utils/imap/client";
import type { SmtpSettings } from "@/utils/imap/mail";

export type MailServerSettings = { imap: ImapSettings; smtp: SmtpSettings };
