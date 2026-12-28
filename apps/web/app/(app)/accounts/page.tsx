import { connection } from "next/server";
import { AccountsContent } from "@/app/(app)/accounts/AccountsContent";
import { isImapEnabled } from "@/utils/imap/config";

export default async function AccountsPage() {
  // The mail server is configured at run time, so a build must not decide this.
  await connection();
  return <AccountsContent imapEnabled={isImapEnabled()} />;
}
