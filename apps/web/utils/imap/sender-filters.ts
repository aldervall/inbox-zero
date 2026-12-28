import type { EmailFilter, EmailProvider } from "@/utils/email/types";
import type { Logger } from "@/utils/logger";
import {
  findAutoArchiveFilters,
  findSenderFilters,
} from "@/utils/senders/filters";
import type { ParsedMessage } from "@/utils/types";

/** A filter this app stores itself, so it knows since when it applies. */
type StoredFilter = EmailFilter & { createdAt?: Date };

/**
 * IMAP has no portable server filters, so the filters a user sets for a sender
 * are applied to new inbox mail here. Returns whether the mail was archived.
 * Repeating it after a failure is safe: labels are set once, and archived mail
 * has left the inbox.
 */
export async function applySenderFilters({
  provider,
  message,
  logger,
}: {
  provider: EmailProvider;
  message: ParsedMessage;
  logger: Logger;
}): Promise<boolean> {
  const { from } = message.headers;
  const filters: StoredFilter[] = await provider.getFiltersList();
  const matching = findSenderFilters(filters, from).filter((filter) =>
    arrivedAfter(message, filter),
  );
  if (!matching.length) return false;

  const labelIds = new Set(
    matching.flatMap((filter) => filter.action?.addLabelIds ?? []),
  );
  for (const labelId of labelIds) {
    await provider.labelMessage({
      messageId: message.id,
      labelId,
      labelName: null,
    });
  }
  const isAutoArchived =
    findAutoArchiveFilters(matching, from, provider).length > 0;
  if (isAutoArchived) await provider.archiveMessage(message.id);

  logger.info("Applied sender filters", {
    labels: labelIds.size,
    isAutoArchived,
  });
  return isAutoArchived;
}

// Retries and reconnects can reach mail that is older than the filter.
function arrivedAfter(message: ParsedMessage, { createdAt }: StoredFilter) {
  if (!createdAt) return true;
  // Mail servers report whole seconds, so allow for the lost fraction.
  return Number(message.internalDate) >= createdAt.getTime() - 1000;
}
