import type { GetAuthLinkUrlResponse } from "@/app/api/google/linking/auth-url/route";
import type { GetOutlookAuthLinkUrlResponse } from "@/app/api/outlook/linking/auth-url/route";
import {
  isImapProvider,
  isMicrosoftProvider,
} from "@/utils/email/provider-types";
import { prefixPath } from "@/utils/path";

/**
 * An IMAP mailbox has no OAuth page: its password is entered in the app.
 * Otherwise initiates the OAuth account linking flow for Google or Microsoft.
 * Returns a URL to redirect the user to (OAuth provider, or /logout if
 * the session is stale).
 *
 * Pass `reconnectEmailAccountId` when refreshing an existing mailbox so the
 * provider is asked for that identity and the callback rejects a different one.
 * Omit it when adding a new account.
 * @throws Error if the request fails for a non-recoverable reason. The
 * message is safe to show to the user.
 */
export async function getAccountLinkingUrl(
  provider: string,
  options?: { reconnectEmailAccountId?: string },
): Promise<string> {
  if (isImapProvider(provider)) {
    return options?.reconnectEmailAccountId
      ? prefixPath(options.reconnectEmailAccountId, "/permissions/consent")
      : "/accounts";
  }

  const isMicrosoft = isMicrosoftProvider(provider);
  const apiProvider = isMicrosoft ? "outlook" : "google";
  const query = options?.reconnectEmailAccountId
    ? `?emailAccountId=${encodeURIComponent(options.reconnectEmailAccountId)}`
    : "";

  const response = await fetch(`/api/${apiProvider}/linking/auth-url${query}`, {
    method: "GET",
    headers: { "Content-Type": "application/json" },
  });

  if (!response.ok) {
    const errorBody = (await response.json().catch(() => null)) as {
      error?: string;
      isKnownError?: boolean;
      redirectTo?: string;
    } | null;

    if (response.status === 401 && errorBody?.redirectTo) {
      return errorBody.redirectTo;
    }

    if (errorBody?.isKnownError && errorBody.error) {
      throw new Error(errorBody.error);
    }

    throw new Error(
      `Failed to initiate ${isMicrosoft ? "Microsoft" : "Google"} account linking`,
    );
  }

  const data: GetAuthLinkUrlResponse | GetOutlookAuthLinkUrlResponse =
    await response.json();

  return data.url;
}
