import { createHash } from "node:crypto";

// Without NUL characters, which Postgres rejects.
const MESSAGE_ID_PATTERN = /<[^<>\s\0]+>/g;
// The sender chooses these. Longer ones do not fit in the database index.
const MAX_ID_LENGTH = 500;
const MAX_IDS = 100;

export function parseMessageIds(value: string | null | undefined): string[] {
  const ids = [...new Set(value?.match(MESSAGE_ID_PATTERN) ?? [])];
  // The first names the thread, and the last are the closest ancestors.
  const kept = ids.length > MAX_IDS ? [ids[0], ...ids.slice(1 - MAX_IDS)] : ids;
  return kept.map((id) =>
    id.length > MAX_ID_LENGTH
      ? `<${createHash("sha256").update(id).digest("hex")}>`
      : id,
  );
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
