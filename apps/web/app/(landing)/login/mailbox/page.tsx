import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { MailboxSignInForm } from "@/app/(landing)/login/mailbox/MailboxSignInForm";
import { auth } from "@/utils/auth";
import { getBrandTitle } from "@/utils/branding";
import { WELCOME_PATH } from "@/utils/config";
import { getEnabledLoginProviders } from "@/utils/oauth/login-providers";
import { normalizeInternalPath } from "@/utils/path";
import { buildRedirectUrl } from "@/utils/redirect";

export const metadata: Metadata = {
  title: getBrandTitle("Sign in with email and password"),
};

export default async function MailboxLoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const params = await searchParams;
  const callbackURL =
    normalizeInternalPath(
      typeof params.next === "string" ? params.next : undefined,
    ) ?? WELCOME_PATH;
  const session = await auth();
  if (session?.user) redirect(callbackURL);
  if (!getEnabledLoginProviders().has("imap")) {
    redirect(buildRedirectUrl("/login", { next: callbackURL }));
  }

  return (
    <main className="flex min-h-screen items-center justify-center px-6 py-12">
      <div className="w-full max-w-sm">
        <MailboxSignInForm callbackURL={callbackURL} />
      </div>
    </main>
  );
}
