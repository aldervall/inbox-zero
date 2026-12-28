import { NextResponse } from "next/server";
import { withEmailAccount } from "@/utils/middleware";
import prisma from "@/utils/prisma";

export type GetMailboxSyncStatusResponse = Awaited<ReturnType<typeof getData>>;

export const GET = withEmailAccount(
  "user/mailbox-sync-status",
  async (request) => {
    const result = await getData(request.auth.emailAccountId);
    return NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
  },
);

/** Progress of the first copy of an IMAP mailbox into the local index. */
async function getData(emailAccountId: string) {
  const emailAccount = await prisma.emailAccount.findUnique({
    where: { id: emailAccountId },
    select: {
      account: { select: { provider: true, disconnectedAt: true } },
      imapMailbox: { select: { initializedAt: true } },
    },
  });
  const syncing =
    emailAccount?.account.provider === "imap" &&
    !emailAccount.account.disconnectedAt &&
    !emailAccount.imapMailbox?.initializedAt;
  if (!syncing) return { syncing: false as const };

  const messageCount = await prisma.imapMessage.count({
    where: { mailboxId: emailAccountId, deletedAt: null },
  });
  return { syncing: true as const, messageCount };
}
