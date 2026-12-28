import { createHash } from "node:crypto";

const MESSAGE_ID_PATTERN = /<[^<>\s]+>/g;

export function parseMessageIds(value: string | null | undefined): string[] {
  return [...new Set(value?.match(MESSAGE_ID_PATTERN) ?? [])];
}

/**
 * The thread a message starts or belongs to when none of its ancestors are
 * indexed. Derived from the oldest known ancestor, so replies agree on the
 * thread whatever order they arrive in.
 */
export function threadIdFromHeaders(message: {
  id: string;
  rfc822MessageId: string | null;
  inReplyTo: string | null;
  references: string[];
}): string {
  const root =
    message.references[0] ??
    message.inReplyTo ??
    message.rfc822MessageId ??
    message.id;
  return createHash("sha256").update(root).digest("hex").slice(0, 32);
}
