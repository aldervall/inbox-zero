import { createHash } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const provider = await vi.hoisted(async () => {
  const { createServer } = await import("node:http");
  const { exportJWK, generateKeyPair } = await import("jose");
  const keys = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k", alg: "RS256" };
  const state = {
    issuer: "",
    signingKey: keys.privateKey,
    realKey: keys.privateKey,
    idToken: undefined as string | undefined,
    userInfo: {} as Record<string, unknown>,
    tokenRequest: undefined as
      | { authorization: string | undefined; body: URLSearchParams }
      | undefined,
    close: () => server.close(),
  };
  const server = createServer(async (request, response) => {
    const send = (body: unknown) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(body));
    };
    if (request.url === "/.well-known/openid-configuration") {
      return send({
        issuer: state.issuer,
        authorization_endpoint: `${state.issuer}/authorize`,
        token_endpoint: `${state.issuer}/token`,
        userinfo_endpoint: `${state.issuer}/userinfo`,
        jwks_uri: `${state.issuer}/jwks`,
        id_token_signing_alg_values_supported: ["RS256"],
      });
    }
    if (request.url === "/jwks") return send({ keys: [jwk] });
    if (request.url === "/userinfo") return send(state.userInfo);

    let body = "";
    for await (const chunk of request) body += chunk;
    state.tokenRequest = {
      authorization: request.headers.authorization,
      body: new URLSearchParams(body),
    };
    send({
      access_token: "access",
      token_type: "Bearer",
      id_token: state.idToken,
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No port");
  state.issuer = `http://127.0.0.1:${address.port}`;

  process.env.OIDC_ISSUER_URL = state.issuer;
  process.env.OIDC_CLIENT_ID = "inbox-client";
  process.env.OIDC_CLIENT_SECRET = "inbox-secret";
  process.env.IMAP_HOST = "imap.example.com";
  process.env.SMTP_HOST = "smtp.example.com";
  process.env.AUTH_ALLOWED_EMAIL_DOMAINS = "example.com";
  return state;
});

vi.mock("@/utils/imap/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/imap/client")>()),
  connectImap: async () => ({ logout: async () => {}, close: () => {} }),
}));
vi.mock("@/utils/imap/watcher", () => ({ startImapAccount: vi.fn() }));
vi.mock("@/utils/redis", () => ({
  redis: { eval: async () => 1, del: async () => 1 },
}));

import { generateKeyPair, SignJWT } from "jose";
import { betterAuthConfig } from "@/utils/auth";
import { connectMailbox, signInWithMailbox } from "@/utils/imap/sign-in";
import { createScopedLogger } from "@/utils/logger";
import prisma from "@/utils/prisma";

const BASE_URL = "http://localhost:3000";
const email = "oidc-login-test@example.com";
const mailbox = {
  email,
  password: "mailbox password",
  clientIp: "203.0.113.1",
  logger: createScopedLogger("test/oidc-login"),
};

// The provider is a local stub; Better Auth, its hooks and the database are real.
describe.skipIf(!process.env.RUN_DB_TESTS)("OIDC login", () => {
  beforeEach(async () => {
    provider.signingKey = provider.realKey;
    await prisma.user.deleteMany({
      where: { email: { startsWith: "oidc-login-" } },
    });
  });

  afterAll(async () => {
    provider.close();
    await prisma.user.deleteMany({
      where: { email: { startsWith: "oidc-login-" } },
    });
  });

  it("creates a user without a mailbox, using PKCE, state and a nonce", async () => {
    const { authorizeUrl, location, signedIn } = await login();

    expect(signedIn).toBe(true);
    expect(location).toBe("/connect-mailbox");
    const query = authorizeUrl.searchParams;
    expect(query.get("redirect_uri")).toBe(
      `${BASE_URL}/api/auth/callback/oidc`,
    );
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(query.get("scope")).toBe("openid profile email");
    const { authorization, body } = provider.tokenRequest!;
    expect(authorization).toBe(
      `Basic ${Buffer.from("inbox-client:inbox-secret").toString("base64")}`,
    );
    expect(
      createHash("sha256")
        .update(body.get("code_verifier")!)
        .digest("base64url"),
    ).toBe(query.get("code_challenge"));

    const user = await findUser();
    expect(user?.accounts).toMatchObject([
      {
        provider: "oidc",
        providerAccountId: `${provider.issuer}|subject-1`,
      },
    ]);
    expect(user?.emailAccounts).toEqual([]);
  });

  it.each([
    ["accepts", "matches", "subject-1", true],
    ["rejects", "differs", "subject-2", false],
  ])("%s a userinfo email when its subject %s", async (_verb, _name, sub, accepted) => {
    provider.userInfo = { sub, email, email_verified: true, name: "Test" };

    const { signedIn } = await login({
      email: undefined,
      email_verified: undefined,
    });
    expect(signedIn).toBe(accepted);
    expect(await countUsers()).toBe(accepted ? 1 : 0);
  });

  it("recognizes a returning person by subject, not by email", async () => {
    await login();
    const { signedIn } = await login({
      email: "oidc-login-renamed@example.com",
      email_verified: false,
    });

    expect(signedIn).toBe(true);
    expect(await countUsers()).toBe(1);
  });

  it("adds the mailbox to the signed-in OIDC user", async () => {
    await login();
    const user = await findUser();
    await connectMailbox({ ...mailbox, userId: user!.id });

    await expect(signInWithMailbox(mailbox)).resolves.toMatchObject({
      userId: user!.id,
    });
    expect((await login()).signedIn).toBe(true);
    expect(await countUsers()).toBe(1);
  });

  it("opens the account of someone who first signed in with their mailbox", async () => {
    const { userId } = await signInWithMailbox(mailbox);

    expect((await login()).signedIn).toBe(true);

    const user = await findUser();
    expect(user?.id).toBe(userId);
    expect(user?.accounts.map((account) => account.provider).sort()).toEqual([
      "imap",
      "oidc",
    ]);
    expect(user?.emailAccounts).toHaveLength(1);
  });

  it.each([
    ["false", false],
    ["missing", undefined],
  ])("does not open an existing account when email_verified is %s", async (_name, email_verified) => {
    await signInWithMailbox(mailbox);
    const { signedIn, location } = await login({ email_verified });

    expect(signedIn).toBe(false);
    expect(location).toContain("/login/error");
    expect((await findUser())?.accounts).toHaveLength(1);
  });

  it("does not create a user for an unverified email", async () => {
    const { signedIn, location } = await login({ email_verified: false });

    expect(signedIn).toBe(false);
    expect(location?.toLowerCase()).toContain("error=email_not_verified");
    expect(await countUsers()).toBe(0);
  });

  it("applies the signup allowlist", async () => {
    const { signedIn, location } = await login({
      email: "oidc-login-test@elsewhere.test",
    });

    expect(signedIn).toBe(false);
    expect(location?.toLowerCase()).toContain("error=signup_not_allowed");
    expect(await countUsers()).toBe(0);
  });

  it("refuses a user whose access the organization disabled", async () => {
    await login();
    await prisma.user.update({
      where: { email },
      data: { scimAccessDisabled: true },
    });

    expect((await login()).signedIn).toBe(false);
  });

  it.each([
    ["issuer", { iss: "https://attacker.example" }],
    ["audience", { aud: "another-client" }],
    ["nonce", { nonce: "from another sign-in" }],
    ["expiry", { exp: Math.floor(Date.now() / 1000) - 600 }],
  ])("rejects an ID token with the wrong %s", async (_name, claims) => {
    expect((await login(claims)).signedIn).toBe(false);
    expect(await countUsers()).toBe(0);
  });

  it("rejects an ID token signed with another key", async () => {
    provider.signingKey = (await generateKeyPair("RS256")).privateKey;

    expect((await login()).signedIn).toBe(false);
    expect(await countUsers()).toBe(0);
  });

  it("rejects a callback that did not start in this browser", async () => {
    expect((await login({}, { withCookies: false })).signedIn).toBe(false);
    expect(await countUsers()).toBe(0);
  });

  it("does not accept an ID token posted by the client", async () => {
    const response = await startLogin({
      idToken: { token: await createIdToken({}) },
    });

    expect(response.ok).toBe(false);
    expect(await countUsers()).toBe(0);
  });
});

async function login(
  claims: Record<string, unknown> = {},
  { withCookies = true } = {},
) {
  const start = await startLogin({ callbackURL: "/connect-mailbox" });
  const { url } = await start.json();
  const authorizeUrl = new URL(url);
  provider.idToken = await createIdToken({
    nonce: authorizeUrl.searchParams.get("nonce"),
    ...claims,
  });

  const callback = new URL(`${BASE_URL}/api/auth/callback/oidc`);
  callback.searchParams.set("code", "code");
  callback.searchParams.set("state", authorizeUrl.searchParams.get("state")!);
  const response = await betterAuthConfig
    .handler(
      new Request(callback, {
        headers: withCookies ? { cookie: getCookies(start) } : {},
      }),
    )
    .catch((error) => error as Response);

  return {
    authorizeUrl,
    location: response.headers?.get("location"),
    signedIn: getCookies(response).includes("session_token="),
  };
}

function startLogin(body: Record<string, unknown>) {
  return betterAuthConfig.handler(
    new Request(`${BASE_URL}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL },
      body: JSON.stringify({ provider: "oidc", ...body }),
    }),
  );
}

function createIdToken(claims: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: provider.issuer,
    aud: "inbox-client",
    sub: "subject-1",
    iat: now,
    exp: now + 300,
    email,
    email_verified: true,
    name: "Test Person",
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "k" })
    .sign(provider.signingKey);
}

function getCookies(response: Response) {
  return (response.headers?.getSetCookie?.() ?? [])
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

function findUser() {
  return prisma.user.findUnique({
    where: { email },
    include: { accounts: true, emailAccounts: true },
  });
}

function countUsers() {
  return prisma.user.count({ where: { email: { startsWith: "oidc-login-" } } });
}
