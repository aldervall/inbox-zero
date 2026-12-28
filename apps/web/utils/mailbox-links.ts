import { isImapProvider } from "@/utils/email/provider-types";
import { prefixPath } from "@/utils/path";
import { getEmailSearchUrl, getEmailUrl } from "@/utils/url";

type MailboxLinkAccount = {
  emailAccountId: string;
  userEmail: string;
  provider: string;
};

// An IMAP mailbox has no webmail address we know of, so its links open the
// message or search in this app instead.

export function getThreadLink(
  threadId: string,
  { emailAccountId, userEmail, provider }: MailboxLinkAccount,
) {
  if (isImapProvider(provider)) {
    return prefixPath(
      emailAccountId,
      `/mail?${new URLSearchParams({ "thread-id": threadId })}`,
    );
  }
  return getEmailUrl(threadId, userEmail, provider);
}

export function getAddressSearchLink(
  address: string,
  { emailAccountId, userEmail, provider }: MailboxLinkAccount,
  field: "from" | "to" = "from",
) {
  if (isImapProvider(provider)) {
    return prefixPath(
      emailAccountId,
      `/mail?${new URLSearchParams({ q: `${field}:${address}` })}`,
    );
  }
  return getEmailSearchUrl(address, userEmail, provider, field);
}
