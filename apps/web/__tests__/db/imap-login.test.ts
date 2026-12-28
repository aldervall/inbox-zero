import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const { cookieJar } = vi.hoisted(() => {
  process.env.IMAP_HOST = "imap.example.com";
  process.env.SMTP_HOST = "smtp.example.com";
  return { cookieJar: new Map<string, string>() };
});

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.1" }),
  cookies: async () => ({
    get: (name: string) => ({ name, value: cookieJar.get(name) }),
    set: (name: string, value: string) => cookieJar.set(name, value),
  }),
}));
vi.mock("@/utils/imap/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/imap/client")>()),
  connectImap: async () => ({ logout: async () => {}, close: () => {} }),
}));
vi.mock("@/utils/imap/watcher", () => ({ startImapAccount: vi.fn() }));
vi.mock("@/utils/redis", () => ({
  redis: { eval: async () => 1, del: async () => 1 },
}));

import { signInWithMailboxAction } from "@/utils/actions/imap";
import { betterAuthConfig } from "@/utils/auth";
import prisma from "@/utils/prisma";

const email = "imap-login-test@example.com";

describe.skipIf(!process.env.RUN_DB_TESTS)("mailbox login", () => {
  beforeEach(removeTestUser);
  afterAll(removeTestUser);

  it("starts a session that Better Auth accepts, for the same user each time", async () => {
    const first = await signIn();
    const second = await signIn();

    expect(first?.user.email).toBe(email);
    expect(second?.user.id).toBe(first?.user.id);
    expect(second?.session.token).not.toBe(first?.session.token);
  });

  it("stores the password encrypted", async () => {
    await signIn();

    const [row] = await prisma.$queryRaw<{ refresh_token: string }[]>`
      SELECT refresh_token FROM "Account"
      WHERE provider = 'imap' AND "providerAccountId" = ${email}`;
    expect(row.refresh_token).toBeTruthy();
    expect(row.refresh_token).not.toContain("mailbox password");
  });
});

async function signIn() {
  const result = await signInWithMailboxAction({
    email,
    password: "mailbox password",
  });
  expect(result?.serverError).toBeUndefined();

  const cookie = [...cookieJar]
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}=${encodeURIComponent(value)}`)
    .join("; ");
  return betterAuthConfig.api.getSession({ headers: new Headers({ cookie }) });
}

async function removeTestUser() {
  cookieJar.clear();
  await prisma.user.deleteMany({ where: { email } });
}
