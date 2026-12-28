import { env } from "@/env";
import type { MailServerSettings } from "@/utils/imap/settings";

export function isImapEnabled() {
  return Boolean(env.IMAP_HOST && env.SMTP_HOST);
}

export function getMailServerSettings(credentials: {
  username: string;
  password: string;
}): MailServerSettings {
  if (!env.IMAP_HOST || !env.SMTP_HOST) {
    throw new Error("IMAP_HOST and SMTP_HOST must be set to use IMAP accounts");
  }
  return {
    imap: { host: env.IMAP_HOST, port: env.IMAP_PORT, ...credentials },
    smtp: { host: env.SMTP_HOST, port: env.SMTP_PORT, ...credentials },
  };
}
