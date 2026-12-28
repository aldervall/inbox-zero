import { ImapFlow } from "imapflow";
import { SafeError } from "@/utils/error";

export type ImapSettings = {
  host: string;
  port: number;
  username: string;
  password: string;
  /** Tests only: accept the self-signed certificate of a local server. */
  allowSelfSignedCertificate?: boolean;
};

export class ImapAuthenticationError extends Error {
  constructor() {
    // Account health checks recognise this code and disconnect the mailbox.
    super("invalid_grant: the mail server rejected the username or password");
    this.name = "ImapAuthenticationError";
  }
}

type PooledConnection = {
  client: ImapFlow;
  credentials: string;
  idleTimer?: NodeJS.Timeout;
  users: number;
};

const IDLE_CLOSE_MS = 60_000;
const IMPLICIT_TLS_PORT = 993;
// Refusals that say nothing about the password. Taking them for a wrong one
// would erase it and disconnect the mailbox.
const TEMPORARY_REFUSALS = new Set([
  "UNAVAILABLE",
  "LIMIT",
  "INUSE",
  "SERVERBUG",
  "CONTACTADMIN",
  "THROTTLED",
]);

declare global {
  var imapConnections: Map<string, Promise<PooledConnection>> | undefined;
  var imapQueues: Map<string, Promise<unknown>> | undefined;
}

// Startup code, routes and actions can each load their own copy of this module.
// Only one queue per mailbox keeps a sync from overlapping a move.
globalThis.imapConnections ??= new Map();
globalThis.imapQueues ??= new Map();
const connections = globalThis.imapConnections;
const queues = globalThis.imapQueues;

/** Every stored uid is void once the server renumbers or recreates a folder. */
export class ImapFolderChangedError extends SafeError {
  constructor() {
    super(
      "This folder changed on the mail server. Please try again in a moment.",
    );
    this.name = "ImapFolderChangedError";
  }
}

/** Runs `task` in a folder, provided the stored uids still apply to it. */
export async function withSelectedFolder<T>(
  client: ImapFlow,
  folder: { path: string; uidValidity: bigint },
  options: { readOnly: boolean },
  task: () => Promise<T>,
): Promise<T> {
  const lock = await client.getMailboxLock(folder.path, options);
  try {
    if (!client.mailbox || client.mailbox.uidValidity !== folder.uidValidity) {
      throw new ImapFolderChangedError();
    }
    return await task();
  } finally {
    lock.release();
  }
}

export async function connectImap(settings: ImapSettings): Promise<ImapFlow> {
  const secure =
    settings.port === IMPLICIT_TLS_PORT ||
    !!settings.allowSelfSignedCertificate;
  const client = new ImapFlow({
    host: settings.host,
    port: settings.port,
    secure,
    // Never send a password over an unencrypted connection.
    ...(secure ? {} : { doSTARTTLS: true }),
    auth: { user: settings.username, pass: settings.password },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 5 * 60_000,
    ...(settings.allowSelfSignedCertificate && {
      tls: { rejectUnauthorized: false },
    }),
  });
  // Without a listener a dropped connection would crash the process. The next
  // command on the connection reports the failure to its caller.
  client.on("error", () => undefined);
  try {
    await client.connect();
  } catch (error) {
    client.close();
    if (isAuthenticationFailure(error)) throw new ImapAuthenticationError();
    throw error;
  }
  return client;
}

/**
 * Runs `task` with the mailbox's shared connection. Tasks for one mailbox run
 * one at a time, so a sync never sees one of our own moves half done.
 */
export async function withImapConnection<T>(
  mailboxId: string,
  settings: ImapSettings,
  task: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  const previous = queues.get(mailboxId) ?? Promise.resolve();
  const run = previous
    .catch(() => undefined)
    .then(async () => {
      const connection = await acquire(mailboxId, settings);
      try {
        return await task(connection.client);
      } finally {
        release(mailboxId, connection);
      }
    });
  queues.set(mailboxId, run);
  try {
    return await run;
  } finally {
    if (queues.get(mailboxId) === run) queues.delete(mailboxId);
  }
}

async function acquire(mailboxId: string, settings: ImapSettings) {
  const credentials = JSON.stringify(settings);
  const existing = await connections.get(mailboxId)?.catch(() => undefined);
  if (existing) {
    if (existing.client.usable && existing.credentials === credentials) {
      clearTimeout(existing.idleTimer);
      existing.users++;
      return existing;
    }
    clearTimeout(existing.idleTimer);
    existing.client.close();
  }
  const pending = connectImap(settings).then((client) => ({
    client,
    credentials,
    users: 1,
  }));
  connections.set(mailboxId, pending);
  try {
    return await pending;
  } catch (error) {
    connections.delete(mailboxId);
    throw error;
  }
}

function release(mailboxId: string, connection: PooledConnection) {
  connection.users--;
  if (connection.users > 0) return;
  connection.idleTimer = setTimeout(() => {
    connections.delete(mailboxId);
    connection.client.logout().catch(() => connection.client.close());
  }, IDLE_CLOSE_MS);
  connection.idleTimer.unref();
}

export function isAuthenticationFailure(error: unknown) {
  if (
    typeof error !== "object" ||
    error === null ||
    !("authenticationFailed" in error) ||
    error.authenticationFailed !== true
  ) {
    return false;
  }
  const code = "serverResponseCode" in error ? error.serverResponseCode : "";
  return !TEMPORARY_REFUSALS.has(String(code).toUpperCase());
}
