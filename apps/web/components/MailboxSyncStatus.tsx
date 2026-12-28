"use client";

import useSWR from "swr";
import { Plural, Trans } from "@lingui/react/macro";
import { Loader2Icon } from "lucide-react";
import type { GetMailboxSyncStatusResponse } from "@/app/api/user/mailbox-sync-status/route";
import { useAccount } from "@/providers/EmailAccountProvider";
import { cn } from "@/utils";
import { isImapProvider } from "@/utils/email/provider-types";
import { getAccountScopedKey } from "@/utils/swr";

const POLL_INTERVAL_MS = 3000;

/** Explains a still empty mailbox while its mail is copied the first time. */
export function MailboxSyncStatus({ className }: { className?: string }) {
  const { emailAccountId, provider } = useAccount();
  const { data } = useSWR<GetMailboxSyncStatusResponse>(
    isImapProvider(provider)
      ? getAccountScopedKey("/api/user/mailbox-sync-status", emailAccountId)
      : null,
    {
      refreshInterval: (latest) => (latest?.syncing ? POLL_INTERVAL_MS : 0),
    },
  );
  if (!data?.syncing) return null;

  return (
    <div
      role="status"
      className={cn(
        "flex items-center gap-2 border-border border-b bg-background px-4 py-2 text-muted-foreground text-sm",
        className,
      )}
    >
      <Loader2Icon className="size-4 shrink-0 animate-spin" />
      <span>
        <Trans>Getting your email. You can keep going while this runs.</Trans>{" "}
        <span className="tabular-nums">
          <Plural
            value={data.messageCount}
            one="# email so far"
            other="# emails so far"
          />
        </span>
      </span>
    </div>
  );
}
