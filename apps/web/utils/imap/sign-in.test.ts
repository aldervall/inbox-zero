import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { createTestLogger } from "@/__tests__/helpers";

const { mockEnv, connectImap, startImapAccount, createUser, attempts } =
  vi.hoisted(() => ({
    mockEnv: {
      NODE_ENV: "test",
      AUTH_SECRET: "test-secret",
      IMAP_HOST: "imap.example.com" as string | undefined,
      IMAP_PORT: 993,
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: 465,
      IMAP_LOGIN_ENABLED: true,
      AUTH_ALLOWED_EMAILS: [] as string[],
      AUTH_ALLOWED_EMAIL_DOMAINS: [] as string[],
    },
    connectImap: vi.fn(),
    startImapAccount: vi.fn(),
    createUser: vi.fn(),
    attempts: { counts: new Map<string, number>(), available: true },
  }));

vi.mock("server-only", () => ({}));
vi.mock("@/env", () => ({ env: mockEnv }));
vi.mock("@/utils/prisma");
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => Promise<void>) => task(),
}));
vi.mock("@/utils/auth", () => ({
  autoJoinOrganization: vi.fn(),
  betterAuthConfig: {
    $context: Promise.resolve({
      internalAdapter: {
        createUser: (...args: unknown[]) => createUser(...args),
      },
    }),
  },
}));
vi.mock("@/utils/imap/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/imap/client")>()),
  connectImap: (...args: unknown[]) => connectImap(...args),
}));
vi.mock("@/utils/imap/watcher", () => ({
  startImapAccount: (...args: unknown[]) => startImapAccount(...args),
}));
vi.mock("@/utils/premium/seats", () => ({
  updateAccountSeats: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/utils/error-messages", () => ({
  clearAccountDisconnectedErrorIfResolved: vi.fn(),
}));
vi.mock("@/utils/redis", () => ({
  redis: {
    eval: async (_script: string, [key]: string[]) => {
      if (!attempts.available) throw new Error("redis is down");
      const count = (attempts.counts.get(key) ?? 0) + 1;
      attempts.counts.set(key, count);
      return count;
    },
    del: async (...keys: string[]) => {
      for (const key of keys) attempts.counts.delete(key);
    },
  },
}));

import { ImapAuthenticationError } from "@/utils/imap/client";
import { connectMailbox, signInWithMailbox } from "./sign-in";

const WRONG_PASSWORD = "The email address or password is incorrect.";
const ALREADY_LINKED = /already connected in another way/;
const LOCKED_OUT = /Too many sign-in attempts/;

const credentials = {
  email: "Person@Example.com ",
  password: "mailbox password",
  clientIp: "203.0.113.1",
  logger: createTestLogger(),
};

beforeEach(() => {
  vi.clearAllMocks();
  attempts.counts.clear();
  attempts.available = true;
  mockEnv.IMAP_LOGIN_ENABLED = true;
  mockEnv.IMAP_HOST = "imap.example.com";
  mockEnv.AUTH_ALLOWED_EMAILS = [];
  mockEnv.AUTH_ALLOWED_EMAIL_DOMAINS = [];
  connectImap.mockResolvedValue({
    logout: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  });
  createUser.mockResolvedValue({ id: "new-user" });
  prisma.emailAccount.findUnique.mockResolvedValue(null);
  prisma.user.findUnique.mockResolvedValue(null);
  prisma.account.create.mockResolvedValue({
    emailAccount: { id: "new-mailbox" },
  } as never);
});

describe("mailbox password sign-in", () => {
  it("creates the user and mailbox on the first sign-in", async () => {
    await expect(signInWithMailbox(credentials)).resolves.toEqual({
      userId: "new-user",
      emailAccountId: "new-mailbox",
    });

    expect(connectImap).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "imap.example.com",
        username: "person@example.com",
        password: "mailbox password",
      }),
    );
    const { data } = prisma.account.create.mock.calls[0][0];
    expect(data).toMatchObject({
      userId: "new-user",
      provider: "imap",
      providerAccountId: "person@example.com",
      refresh_token: "mailbox password",
      disconnectedAt: null,
      emailAccount: { create: { email: "person@example.com" } },
    });
    expect(data.access_token).toMatch(/^[0-9a-f]{64}$/);
    expect(startImapAccount).toHaveBeenCalledWith("new-mailbox");
  });

  it("stores the new password and reconnects a known mailbox", async () => {
    mockMailbox({ userId: "owner", provider: "imap" });

    await expect(signInWithMailbox(credentials)).resolves.toEqual({
      userId: "owner",
      emailAccountId: "mailbox",
    });

    expect(prisma.account.update).toHaveBeenCalledWith({
      where: { id: "account", userId: "owner", provider: "imap" },
      data: expect.objectContaining({
        refresh_token: "mailbox password",
        disconnectedAt: null,
      }),
    });
    expect(createUser).not.toHaveBeenCalled();
    expect(startImapAccount).toHaveBeenCalledWith("mailbox");
  });

  it("writes nothing when the password is wrong", async () => {
    connectImap.mockRejectedValue(new ImapAuthenticationError());

    await expect(signInWithMailbox(credentials)).rejects.toThrow(
      WRONG_PASSWORD,
    );
    expectNothingWritten();
    expect(prisma.emailAccount.findUnique).not.toHaveBeenCalled();
  });

  it("tells an unreachable mail server apart from a wrong password", async () => {
    connectImap.mockRejectedValue(
      Object.assign(new Error("connect failed"), { code: "ECONNREFUSED" }),
    );

    await expect(signInWithMailbox(credentials)).rejects.toThrow(
      /Could not reach the mail server/,
    );
    expectNothingWritten();
  });

  it("refuses new users outside the signup allowlist", async () => {
    mockEnv.AUTH_ALLOWED_EMAIL_DOMAINS = ["allowed.example"];

    await expect(signInWithMailbox(credentials)).rejects.toThrow(
      WRONG_PASSWORD,
    );
    // Asking would let strangers test passwords for other customers' mailboxes.
    expect(connectImap).not.toHaveBeenCalled();
    expectNothingWritten();
  });

  it("does not open an account with the password of a secondary mailbox", async () => {
    mockMailbox({
      userId: "owner",
      provider: "imap",
      userEmail: "owner@example.com",
    });

    await expect(signInWithMailbox(credentials)).rejects.toThrow(
      ALREADY_LINKED,
    );
    expectNothingWritten();
  });

  it("keeps an existing user signed up before the allowlist changed", async () => {
    mockEnv.AUTH_ALLOWED_EMAIL_DOMAINS = ["allowed.example"];
    mockMailbox({ userId: "owner", provider: "imap" });
    prisma.user.findUnique.mockResolvedValue({ id: "owner" } as never);

    await expect(signInWithMailbox(credentials)).resolves.toMatchObject({
      userId: "owner",
    });
  });

  it("does not take over a mailbox connected through another provider", async () => {
    mockMailbox({ userId: "owner", provider: "google" });

    await expect(signInWithMailbox(credentials)).rejects.toThrow(
      ALREADY_LINKED,
    );
    expectNothingWritten();
  });

  it("does not open a user who signs in another way", async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: "owner",
      accounts: [{ provider: "google" }],
    } as never);

    await expect(signInWithMailbox(credentials)).rejects.toThrow(
      ALREADY_LINKED,
    );
    expectNothingWritten();
  });

  it("refuses a user whose access the organization disabled", async () => {
    mockMailbox({ userId: "owner", provider: "imap" });
    prisma.user.findUnique.mockResolvedValue({
      scimAccessDisabled: true,
    } as never);

    await expect(signInWithMailbox(credentials)).rejects.toThrow(
      /disabled by your organization/,
    );
    expectNothingWritten();
  });

  it("locks an address after repeated failures, whatever the client", async () => {
    connectImap.mockRejectedValue(new ImapAuthenticationError());
    for (let attempt = 0; attempt < 50; attempt++) {
      await expect(
        signInWithMailbox({
          ...credentials,
          clientIp: `198.51.100.${attempt}`,
        }),
      ).rejects.toThrow(WRONG_PASSWORD);
    }
    connectImap.mockClear();
    connectImap.mockResolvedValue({ logout: vi.fn(), close: vi.fn() });

    await expect(signInWithMailbox(credentials)).rejects.toThrow(LOCKED_OUT);
    expect(connectImap).not.toHaveBeenCalled();
  });

  it("lets the owner in while a stranger is locked out of the address", async () => {
    connectImap.mockRejectedValue(new ImapAuthenticationError());
    const stranger = (n: number) => ({
      ...credentials,
      clientIp: `2001:db8:1:2::${n.toString(16)}`,
    });
    for (let attempt = 1; attempt <= 10; attempt++) {
      await expect(signInWithMailbox(stranger(attempt))).rejects.toThrow(
        WRONG_PASSWORD,
      );
    }
    await expect(signInWithMailbox(stranger(99))).rejects.toThrow(LOCKED_OUT);

    connectImap.mockResolvedValue({
      logout: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
    });
    mockMailbox({ userId: "owner", provider: "imap" });
    await expect(signInWithMailbox(credentials)).resolves.toMatchObject({
      userId: "owner",
    });
  });

  it("locks a client that tries many addresses", async () => {
    connectImap.mockRejectedValue(new ImapAuthenticationError());
    for (let attempt = 0; attempt < 30; attempt++) {
      await expect(
        signInWithMailbox({
          ...credentials,
          email: `person${attempt}@example.com`,
        }),
      ).rejects.toThrow(WRONG_PASSWORD);
    }

    await expect(signInWithMailbox(credentials)).rejects.toThrow(LOCKED_OUT);
  });

  it("forgets earlier failures for an address after a success", async () => {
    mockMailbox({ userId: "owner", provider: "imap" });
    for (let round = 0; round < 12; round++) {
      await signInWithMailbox(credentials);
    }
    expect(prisma.account.update).toHaveBeenCalledTimes(12);
  });

  it("refuses sign-in while attempts cannot be counted", async () => {
    attempts.available = false;

    await expect(signInWithMailbox(credentials)).rejects.toThrow(
      /temporarily unavailable/,
    );
    expect(connectImap).not.toHaveBeenCalled();
  });

  it("is unavailable without a configured mail server", async () => {
    mockEnv.IMAP_HOST = undefined;

    await expect(signInWithMailbox(credentials)).rejects.toThrow(/not enabled/);
    expect(connectImap).not.toHaveBeenCalled();
  });
});

describe("connecting a mailbox to a signed-in user", () => {
  const input = { ...credentials, userId: "current-user" };

  it("still works when password sign-in is turned off", async () => {
    mockEnv.IMAP_LOGIN_ENABLED = false;

    await expect(signInWithMailbox(credentials)).rejects.toThrow(/not enabled/);
    expect(connectImap).not.toHaveBeenCalled();
    await expect(connectMailbox(input)).resolves.toMatchObject({
      isNewMailbox: true,
    });
  });

  it("adds a new mailbox to that user", async () => {
    await expect(connectMailbox(input)).resolves.toEqual({
      emailAccountId: "new-mailbox",
      isNewMailbox: true,
    });
    expect(prisma.account.create.mock.calls[0][0].data).toMatchObject({
      userId: "current-user",
      provider: "imap",
    });
    expect(createUser).not.toHaveBeenCalled();
  });

  it("stores the changed password of the user's own mailbox", async () => {
    mockMailbox({ userId: "current-user", provider: "imap" });

    await expect(connectMailbox(input)).resolves.toEqual({
      emailAccountId: "mailbox",
      isNewMailbox: false,
    });
    expect(prisma.account.update).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["another user's mailbox", "someone-else", "imap"],
    ["the user's own Google mailbox", "current-user", "google"],
  ])("does not relink %s", async (_name, userId, provider) => {
    mockMailbox({ userId, provider });

    await expect(connectMailbox(input)).rejects.toThrow(ALREADY_LINKED);
    expectNothingWritten();
  });

  it("does not claim an address that identifies another user", async () => {
    prisma.user.findUnique.mockResolvedValue({ id: "someone-else" } as never);

    await expect(connectMailbox(input)).rejects.toThrow(ALREADY_LINKED);
    expectNothingWritten();
  });
});

function mockMailbox({
  userId,
  provider,
  userEmail = "person@example.com",
}: {
  userId: string;
  provider: string;
  userEmail?: string;
}) {
  prisma.emailAccount.findUnique.mockResolvedValue({
    id: "mailbox",
    userId,
    accountId: "account",
    account: { provider },
    user: { email: userEmail },
  } as never);
}

function expectNothingWritten() {
  expect(createUser).not.toHaveBeenCalled();
  expect(prisma.account.create).not.toHaveBeenCalled();
  expect(prisma.account.update).not.toHaveBeenCalled();
  expect(startImapAccount).not.toHaveBeenCalled();
}
