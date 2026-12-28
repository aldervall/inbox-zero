import { NextResponse } from "next/server";
import { z } from "zod";
import {
  encodeMailboxSyncCursor,
  InvalidMailboxSyncCursorError,
} from "@/utils/email/mailbox-sync";
import { isImapProvider } from "@/utils/email/provider-types";
import type { EmailProvider } from "@/utils/email/types";
import { withEmailProvider } from "@/utils/middleware";

export const maxDuration = 60;

const bodySchema = z
  .object({
    after: z
      .string()
      .datetime()
      .transform((value) => new Date(value))
      .optional(),
    cursor: z.string().min(1).max(16_384).optional(),
    limit: z.number().int().min(1).max(100).default(100),
  })
  .superRefine(({ after, cursor }, context) => {
    if (!after && !cursor) {
      context.addIssue({
        code: "custom",
        message: "after is required when cursor is omitted",
        path: ["after"],
      });
    }
  });

const IMAP_START_CURSOR = encodeMailboxSyncCursor({
  version: 1,
  provider: "imap",
  revision: "0",
});

export type MailboxSyncResponse = Awaited<ReturnType<typeof getData>>;

// POST keeps long, opaque Microsoft delta links out of request URLs and access
// logs while preserving a stable native-mobile sync contract.
export const POST = withEmailProvider(
  "mobile/mailbox-sync",
  async (request) => {
    const input = bodySchema.parse(await request.json());

    try {
      return NextResponse.json(
        await getData({
          accountId: request.auth.emailAccountId,
          emailProvider: request.emailProvider,
          ...input,
        }),
      );
    } catch (error) {
      if (error instanceof InvalidMailboxSyncCursorError) {
        return NextResponse.json(
          { error: "Invalid mailbox sync cursor" },
          { status: 400 },
        );
      }
      throw error;
    }
  },
);

async function getData({
  accountId,
  emailProvider,
  cursor,
  after,
  limit,
}: {
  accountId: string;
  emailProvider: Pick<EmailProvider, "getMailboxSyncPage" | "name">;
  cursor?: string;
  after?: Date;
  limit: number;
}) {
  // Without a cursor IMAP reports only later changes, so an app's first sync
  // walks the whole index from its start.
  if (!cursor && isImapProvider(emailProvider.name)) {
    const page = await emailProvider.getMailboxSyncPage({
      cursor: IMAP_START_CURSOR,
      limit,
    });
    return { accountId, ...page, reset: true };
  }

  const page = await emailProvider.getMailboxSyncPage({
    after,
    cursor,
    limit,
  });
  return { accountId, ...page };
}
