import { AsyncLocalStorage } from "node:async_hooks";
import type { ImapFlow } from "imapflow";
import { recordEmailAccountProviderIssue } from "@/utils/email/provider-health";
import { getImapAccountForEmail } from "@/utils/email-account-client";
import { connectImap, ImapAuthenticationError } from "@/utils/imap/client";
import { isImapEnabled } from "@/utils/imap/config";
import { hasNewImapMail } from "@/utils/imap/process-new-mail";
import { syncImapMailbox } from "@/utils/imap/sync";
import { getInternalApiHeaders, getInternalApiUrl } from "@/utils/internal-api";
import { createScopedLogger, type Logger } from "@/utils/logger";
import { notifyMailboxChanged } from "@/utils/mailbox-push";
import prisma from "@/utils/prisma";

const POLL_INTERVAL_MS = 60_000;
const KEEPALIVE_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
const FIRST_RETRY_MS = 2000;
const MAX_RETRY_MS = 5 * 60_000;

type AccountWatcher = { signal: WakeSignal; stop: AbortController };

type WatcherRegistry = {
  accounts: Map<string, AccountWatcher>;
  /** Access token of each login the mail server refused. */
  rejected: Map<string, string>;
  supervisor?: NodeJS.Timeout;
  /** Leaves the request that a watcher happens to be started from. */
  runDetached: ReturnType<typeof AsyncLocalStorage.snapshot>;
};

declare global {
  var imapWatcherRegistry: WatcherRegistry | undefined;
}

const logger = createScopedLogger("imap/watcher");

/** Watches every connected IMAP account until the process ends. */
export function startImapWatcher() {
  const registry = getRegistry();
  if (!isImapEnabled() || registry.supervisor) return;
  registry.supervisor = setInterval(superviseAccounts, POLL_INTERVAL_MS);
  registry.supervisor.unref();
  superviseAccounts();
}

/**
 * Starts watching an account that was just connected. For an account already
 * being watched it triggers a sync right away instead.
 */
export function startImapAccount(emailAccountId: string) {
  if (!isImapEnabled()) return;
  const { accounts, runDetached } = getRegistry();
  const existing = accounts.get(emailAccountId);
  if (existing) {
    existing.signal.wake();
    return;
  }

  const watcher = { signal: new WakeSignal(), stop: new AbortController() };
  accounts.set(emailAccountId, watcher);
  const accountLogger = logger.with({ emailAccountId });
  runDetached(watchAccount, emailAccountId, watcher, accountLogger)
    .catch((error) =>
      accountLogger.error("IMAP account watcher stopped", { error }),
    )
    .finally(() => {
      if (accounts.get(emailAccountId) === watcher) {
        accounts.delete(emailAccountId);
      }
    });
}

export function stopImapWatcher() {
  const registry = getRegistry();
  clearInterval(registry.supervisor);
  registry.supervisor = undefined;
  for (const id of registry.accounts.keys()) stopAccount(id);
}

// Next.js loads this module separately for startup, routes and actions. They
// must share one registry, or each would watch the same accounts.
function getRegistry(): WatcherRegistry {
  globalThis.imapWatcherRegistry ??= {
    accounts: new Map(),
    rejected: new Map(),
    runDetached: AsyncLocalStorage.snapshot(),
  };
  return globalThis.imapWatcherRegistry;
}

/** Notices accounts that were connected or disconnected elsewhere. */
async function superviseAccounts() {
  try {
    const connected = await prisma.emailAccount.findMany({
      where: { account: { provider: "imap", disconnectedAt: null } },
      select: { id: true },
    });
    const { accounts } = getRegistry();
    const ids = new Set(connected.map(({ id }) => id));
    for (const id of accounts.keys()) if (!ids.has(id)) stopAccount(id);
    for (const id of ids) if (!accounts.has(id)) startImapAccount(id);
  } catch (error) {
    logger.warn("Failed to look up IMAP accounts", { error });
  }
}

function stopAccount(emailAccountId: string) {
  const { accounts } = getRegistry();
  const watcher = accounts.get(emailAccountId);
  accounts.delete(emailAccountId);
  watcher?.stop.abort();
  watcher?.signal.wake();
}

async function watchAccount(
  emailAccountId: string,
  { signal, stop }: AccountWatcher,
  accountLogger: Logger,
) {
  let failures = 0;
  while (!stop.signal.aborted) {
    try {
      const outcome = await watchConnection({
        emailAccountId,
        signal,
        stopped: stop.signal,
        onSynced: () => {
          failures = 0;
        },
        logger: accountLogger,
      });
      if (outcome === "rejected") return;
      if (outcome === "credentials_changed") continue;
    } catch (error) {
      failures++;
      accountLogger.warn("IMAP connection lost, will reconnect", {
        error,
        failures,
      });
      // Closing the connection woke the signal, which must not skip the delay.
      signal.clear();
      await signal.wait(reconnectDelay(failures));
    }
  }
}

async function watchConnection({
  emailAccountId,
  signal,
  stopped,
  onSynced,
  logger: accountLogger,
}: {
  emailAccountId: string;
  signal: WakeSignal;
  stopped: AbortSignal;
  onSynced: () => void;
  logger: Logger;
}): Promise<"stopped" | "rejected" | "credentials_changed"> {
  const { rejected } = getRegistry();
  const account = await getImapAccountForEmail({ emailAccountId }).catch(
    (error) => {
      if (error instanceof ImapAuthenticationError) return null;
      throw error;
    },
  );
  // Without a password the account is disconnected.
  if (!account) return "rejected";

  const { accessToken, settings } = account;
  let client: ImapFlow | undefined;
  try {
    // Asking again could lock the account. Only disconnecting it failed.
    if (rejected.get(emailAccountId) === accessToken) {
      throw new ImapAuthenticationError();
    }
    client = await connectImap(settings.imap);
    for (const event of ["exists", "expunge", "flags", "close"] as const) {
      client.on(event, () => signal.wake());
    }
    // Read-only, so that this connection can never expunge or mark mail read.
    await client.mailboxOpen("INBOX", { readOnly: true });

    let revision: bigint | null = null;
    let hasPending = true;
    while (!stopped.aborted) {
      // Changes during the sync below wake the signal again.
      signal.clear();
      await keepAlive(client);
      client.idle().catch(() => undefined);

      await syncImapMailbox({
        mailboxId: emailAccountId,
        settings: settings.imap,
        logger: accountLogger,
      });
      onSynced();

      const mailbox = await prisma.imapMailbox.findUniqueOrThrow({
        where: { emailAccountId },
        select: { revision: true },
      });
      const changed = mailbox.revision !== revision;
      revision = mailbox.revision;
      if (changed) {
        await notifyMailboxChanged({ emailAccountId, logger: accountLogger });
      }
      if (changed || hasPending) {
        hasPending = await hasNewImapMail(emailAccountId);
        if (hasPending) await requestProcessing(emailAccountId, accountLogger);
      }

      await signal.wait(POLL_INTERVAL_MS);
      if (stopped.aborted) break;
      if (!client.usable) throw new Error("The mail server closed the session");
      const current = await getImapAccountForEmail({ emailAccountId });
      if (current.accessToken !== accessToken) return "credentials_changed";
    }
    return "stopped";
  } catch (error) {
    if (!(error instanceof ImapAuthenticationError)) throw error;
    rejected.set(emailAccountId, accessToken);
    await recordEmailAccountProviderIssue({
      emailAccountId,
      provider: "imap",
      error,
      logger: accountLogger,
      operation: "watchMailbox",
      failedAccessToken: accessToken,
    });
    return "rejected";
  } finally {
    client?.close();
  }
}

// A connection dropped by a router looks alive until something is sent.
async function keepAlive(client: ImapFlow) {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("The mail server stopped responding")),
      KEEPALIVE_TIMEOUT_MS,
    );
  });
  try {
    await Promise.race([client.noop(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// The automation uses `after()`, which only works while serving a request. A
// failed call is repeated after the next sync, as the mail is still waiting.
async function requestProcessing(
  emailAccountId: string,
  accountLogger: Logger,
) {
  try {
    const response = await fetch(`${getInternalApiUrl()}/api/imap/webhook`, {
      method: "POST",
      headers: {
        ...getInternalApiHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ emailAccountId }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Unexpected status ${response.status}`);
  } catch (error) {
    accountLogger.warn("Failed to request processing of new IMAP mail", {
      error,
    });
  }
}

function reconnectDelay(failures: number) {
  const delay = Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), MAX_RETRY_MS);
  // Spread out, so that accounts do not all return at once after an outage.
  return delay * (0.75 + Math.random() / 2);
}

/** Remembers a wake-up that arrives while nobody is waiting. */
class WakeSignal {
  private awake = false;
  private resume?: () => void;

  wake() {
    this.awake = true;
    this.resume?.();
  }

  clear() {
    this.awake = false;
  }

  async wait(ms: number) {
    if (this.awake) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.resume = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    this.resume = undefined;
  }
}
