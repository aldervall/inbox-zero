/**
 * The From header for a mailbox: the person's name when we know one. Quotes,
 * brackets and line breaks are dropped, so a name can never add a header or a
 * second address. Other characters are encoded when the message is built.
 */
export function formatSender(name: string | null | undefined, email: string) {
  const clean = name
    ?.replace(/[\p{C}\p{Zl}\p{Zp}"\\<>]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const localPart = email.split("@")[0];
  // Sign-up falls back to the local part, which says less than no name.
  if (!clean || clean.includes("@") || clean.toLowerCase() === localPart) {
    return email;
  }
  return `"${clean}" <${email}>`;
}
