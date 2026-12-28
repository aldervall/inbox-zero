import addressparser from "nodemailer/lib/addressparser";
import {
  type EmailContact,
  MAX_CONTACT_RESULTS,
  normalizeContactCandidates,
} from "@/utils/email/contact";
import { escapeLike, inRole, notInRole } from "@/utils/imap/messages";
import prisma from "@/utils/prisma";

const MAX_MESSAGES = 2000;
const HALF_LIFE_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_NAME_LENGTH = 100;

type Person = { address: string; name?: string; sent: number; score: number };

/**
 * Suggests people from the mailbox's own mail: first those the user wrote to,
 * then those who wrote to the user, by how often and how recently.
 */
export async function searchMailboxContacts({
  mailboxId,
  ownEmail,
  query,
}: {
  mailboxId: string;
  ownEmail: string;
  query: string;
}): Promise<EmailContact[]> {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  // The longest word leaves the fewest messages to go through.
  const [word = ""] = [...words].sort((a, b) => b.length - a.length);
  const contains = { contains: escapeLike(word), mode: "insensitive" as const };
  const recent = {
    orderBy: { internalDate: "desc" as const },
    take: MAX_MESSAGES,
  };
  const [sent, received] = await Promise.all([
    prisma.imapMessage.findMany({
      where: {
        mailboxId,
        deletedAt: null,
        ...inRole("SENT"),
        ...(word && {
          OR: [{ to: contains }, { cc: contains }, { bcc: contains }],
        }),
      },
      select: { to: true, cc: true, bcc: true, internalDate: true },
      ...recent,
    }),
    prisma.imapMessage.findMany({
      where: {
        mailboxId,
        deletedAt: null,
        ...notInRole("SENT", "DRAFT", "TRASH", "SPAM"),
        // Mailing lists and notifications announce themselves with this header.
        listUnsubscribe: null,
        ...(word && { from: contains }),
      },
      select: { from: true, internalDate: true },
      ...recent,
    }),
  ]);

  const people = new Map<string, Person>();
  const now = Date.now();
  const add = (header: string | null, date: Date, isSent: boolean) => {
    const age = Math.max(0, now - date.getTime());
    const weight = 0.5 ** (age / HALF_LIFE_MS);
    for (const { name, address } of addressparser(header ?? "", {
      flatten: true,
    })) {
      if (!address) continue;
      const key = address.toLowerCase();
      const person = people.get(key) ?? { address, sent: 0, score: 0 };
      // Newest mail comes first, so this keeps the name used last.
      person.name ??= cleanName(name, key);
      if (isSent) person.sent += weight;
      else person.score += weight;
      people.set(key, person);
    }
  };
  for (const { to, cc, bcc, internalDate } of sent) {
    for (const header of [to, cc, bcc]) add(header, internalDate, true);
  }
  for (const { from, internalDate } of received) add(from, internalDate, false);
  people.delete(ownEmail.toLowerCase());

  const ranked = [...people.values()]
    .filter((person) => {
      const text = normalize(`${person.name ?? ""} ${person.address}`);
      return words.every((part) => text.includes(part));
    })
    .sort((a, b) => b.sent - a.sent || b.score - a.score);
  return normalizeContactCandidates(
    ranked.map(({ address, name }) => ({ emailAddress: address, name })),
    MAX_CONTACT_RESULTS,
  );
}

function cleanName(name: string | undefined, address: string) {
  const clean = name
    ?.replace(/[\p{Cc}\p{Cf}]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  // A name showing another address could pass for that person.
  if (!clean || clean.includes("@") || clean.toLowerCase() === address) return;
  return clean;
}

function normalize(text: string) {
  return text.normalize("NFC").toLowerCase();
}
