import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { GET } from "./route";

vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({ user: { id: "user-1" } })),
}));
vi.mock("@/utils/redis/account-validation", () => ({
  getEmailAccount: vi.fn(async () => "developer@example.com"),
}));

const connected = { provider: "imap", disconnectedAt: null };

describe("GET /api/user/mailbox-sync-status", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.imapMessage.count.mockResolvedValue(42);
  });

  it.each([
    ["before the sync has begun", null],
    ["while it runs", { initializedAt: null }],
  ])("reports a first sync %s", async (_name, imapMailbox) => {
    expect(await getStatus({ account: connected, imapMailbox })).toEqual({
      syncing: true,
      messageCount: 42,
    });
  });

  it.each([
    [
      "a finished first sync",
      { account: connected, imapMailbox: { initializedAt: new Date() } },
    ],
    [
      "a disconnected mailbox, whose sync cannot finish",
      {
        account: { ...connected, disconnectedAt: new Date() },
        imapMailbox: null,
      },
    ],
    [
      "other providers",
      { account: { ...connected, provider: "google" }, imapMailbox: null },
    ],
  ])("is not syncing for %s", async (_name, emailAccount) => {
    expect(await getStatus(emailAccount)).toEqual({ syncing: false });
  });
});

async function getStatus(emailAccount: unknown) {
  prisma.emailAccount.findUnique.mockResolvedValue(emailAccount as never);
  const response = await GET(
    new NextRequest("http://127.0.0.1/api/user/mailbox-sync-status", {
      headers: { [EMAIL_ACCOUNT_HEADER]: "account-1" },
    }),
    { params: Promise.resolve({}) },
  );
  return response.json();
}
