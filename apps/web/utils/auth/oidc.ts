import { APIError, type BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import type { GenericOAuthConfig } from "better-auth/plugins";
import { decodeJwt } from "jose";
import { env } from "@/env";
import { createScopedLogger } from "@/utils/logger";
import { hasOidcConfig } from "@/utils/oauth/provider-config";

const logger = createScopedLogger("auth/oidc");

const OIDC_PROVIDER_ID = "oidc";

export function getOidcConfig(): GenericOAuthConfig[] {
  if (!hasOidcConfig()) return [];
  const issuer = env.OIDC_ISSUER_URL!;

  return [
    {
      providerId: OIDC_PROVIDER_ID,
      name: env.OIDC_PROVIDER_NAME,
      discoveryUrl: `${withoutTrailingSlash(issuer)}/.well-known/openid-configuration`,
      clientId: env.OIDC_CLIENT_ID!,
      clientSecret: env.OIDC_CLIENT_SECRET!,
      // The default of OpenID Connect; some providers accept nothing else
      // unless the client is registered differently.
      authentication: "basic",
      scopes: env.OIDC_SCOPES.split(/\s+/).filter(Boolean),
      pkce: true,
      requireIdTokenVerification: true,
      disableProviderLogout: true,
      accountSubject: ({ tokens }) =>
        getOidcSubject({ idToken: tokens.idToken, issuer }),
    },
  ];
}

/**
 * Runs after Better Auth verified the ID token's signature, issuer, audience,
 * expiry and nonce. Those checks are skipped for a response without an ID
 * token, and trust whatever issuer the discovery document names, so both cases
 * are refused here. An empty subject ends the sign-in.
 */
export function getOidcSubject({
  idToken,
  issuer,
}: {
  idToken: string | undefined;
  issuer: string;
}) {
  if (!idToken) {
    logger.error("OIDC provider returned no ID token");
    return "";
  }
  const { iss, sub } = decodeJwt(idToken);
  if (
    !iss ||
    !sub ||
    withoutTrailingSlash(iss) !== withoutTrailingSlash(issuer)
  ) {
    logger.error("OIDC issuer does not match OIDC_ISSUER_URL", { iss });
    return "";
  }
  // A subject is only unique within its issuer, so pointing the deployment at
  // another provider must not sign someone in to an earlier user's account.
  return `${iss}|${sub}`;
}

/** An unverified address must not create a user who later owns that address. */
export function assertOidcEmailVerified(
  user: { emailVerified?: boolean | null },
  context: { params?: { id?: string } } | null | undefined,
) {
  if (context?.params?.id !== OIDC_PROVIDER_ID || user.emailVerified) return;

  logger.warn("Blocked OIDC sign-up without a verified email");
  throw APIError.from("FORBIDDEN", {
    message: "The identity provider has not verified this email address",
    code: "EMAIL_NOT_VERIFIED",
  });
}

/**
 * Better Auth also accepts an ID token posted by the client. That skips state,
 * PKCE and our own nonce, so a leaked token could be replayed.
 */
export const oidcCodeFlowOnlyPlugin = {
  id: "oidc-code-flow-only",
  hooks: {
    before: [
      {
        matcher: ({ body }) =>
          body?.provider === OIDC_PROVIDER_ID && !!body.idToken,
        handler: createAuthMiddleware(async () => {
          throw APIError.from("BAD_REQUEST", {
            message: "ID token sign-in is not supported",
            code: "ID_TOKEN_NOT_SUPPORTED",
          });
        }),
      },
    ],
  },
} satisfies BetterAuthPlugin;

function withoutTrailingSlash(url: string) {
  return url.replace(/\/+$/, "");
}
