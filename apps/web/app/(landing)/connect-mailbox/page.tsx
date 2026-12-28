import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { AddAccount } from "@/app/(app)/accounts/AddAccount";
import { MailboxPasswordForm } from "@/components/MailboxPasswordForm";
import { MutedText } from "@/components/Typography";
import { auth } from "@/utils/auth";
import { BRAND_NAME, getBrandTitle } from "@/utils/branding";
import { getConnectMailboxNextPath } from "@/utils/connect-mailbox";
import { isImapEnabled } from "@/utils/imap/config";
import {
  hasGoogleOauthConfig,
  hasMicrosoftOauthConfig,
} from "@/utils/oauth/provider-config";
import prisma from "@/utils/prisma";

export const metadata: Metadata = {
  title: getBrandTitle("Connect Mailbox"),
  description: `Connect a mailbox to continue to ${BRAND_NAME}.`,
  alternates: { canonical: "/connect-mailbox" },
};

export default async function ConnectMailboxPage(props: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const searchParams = await props.searchParams;
  const session = await auth();

  if (!session?.user) redirect("/login");

  const nextPath = getConnectMailboxNextPath(searchParams?.next);
  const emailAccount = await prisma.emailAccount.findFirst({
    where: { userId: session.user.id },
    select: { id: true },
  });

  if (emailAccount) redirect(nextPath);

  const imapEnabled = isImapEnabled();
  const imapOnly =
    imapEnabled && !hasGoogleOauthConfig() && !hasMicrosoftOauthConfig();

  return (
    <div className="flex min-h-screen flex-col justify-center text-foreground">
      <div className="mx-auto flex w-full max-w-md flex-col gap-6 px-4">
        <div className="text-center">
          <h1 className="font-title text-2xl text-foreground">
            Connect your mailbox
          </h1>
          <p className="mt-4 text-muted-foreground">
            {imapOnly
              ? `Enter the password of your mailbox once to start using ${BRAND_NAME}.`
              : imapEnabled
                ? `Connect Gmail, Outlook, or your mail server account to start using ${BRAND_NAME}.`
                : `Connect Gmail or Outlook to start using ${BRAND_NAME}.`}
          </p>
        </div>

        {imapOnly ? (
          <MailboxPasswordForm nextPath={nextPath} />
        ) : (
          <AddAccount
            helperText="You can add more mailboxes later from Accounts."
            imapEnabled={imapEnabled}
          />
        )}

        <MutedText className="text-center">
          {imapEnabled
            ? "Your sign-in details are used here only to connect your inbox data."
            : "Google and Microsoft are used here only to connect your inbox data."}
        </MutedText>
      </div>
    </div>
  );
}
