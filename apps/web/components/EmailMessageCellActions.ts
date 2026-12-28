import { getEmailUrlForMessage } from "@/utils/url";
import { hasMailFolders } from "@/utils/email-folders";

type GetEmailMessageCellActionsOptions = {
  externalUrl?: string;
  hideViewEmailButton?: boolean;
  messageId: string;
  provider?: string;
  threadId: string;
  userEmail?: string | null;
};

export function getEmailMessageCellActions({
  externalUrl,
  hideViewEmailButton,
  messageId,
  provider,
  threadId,
  userEmail,
}: GetEmailMessageCellActionsOptions) {
  if (hideViewEmailButton) return null;

  const openUrl =
    externalUrl ||
    (hasMailFolders(provider)
      ? undefined
      : getEmailUrlForMessage(messageId, threadId, userEmail, provider));

  return {
    openUrl,
    showViewEmailButton: true,
  };
}
