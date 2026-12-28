import { env } from "@/env";
import { isImapEnabled } from "@/utils/imap/config";
import {
  hasAppleOauthConfig,
  hasGoogleOauthConfig,
  hasMicrosoftOauthConfig,
  hasOidcConfig as isOidcConfigured,
} from "@/utils/oauth/provider-config";

export type LoginProvider =
  | "google"
  | "microsoft"
  | "apple"
  | "sso"
  | "imap"
  | "oidc";

export function getEnabledLoginProviders(
  inputs: {
    hasGoogleConfig?: boolean;
    hasMicrosoftConfig?: boolean;
    hasAppleConfig?: boolean;
    ssoLoginEnabled?: boolean;
    imapLoginEnabled?: boolean;
    hasOidcConfig?: boolean;
  } = {},
): ReadonlySet<LoginProvider> {
  const {
    hasGoogleConfig = hasGoogleOauthConfig(),
    hasMicrosoftConfig = hasMicrosoftOauthConfig(),
    hasAppleConfig = hasAppleOauthConfig(),
    ssoLoginEnabled = env.SSO_LOGIN_ENABLED,
    imapLoginEnabled = isImapEnabled() && env.IMAP_LOGIN_ENABLED,
    hasOidcConfig = isOidcConfigured(),
  } = inputs;

  const enabled = new Set<LoginProvider>();

  if (hasGoogleConfig) {
    enabled.add("google");
  }
  if (hasMicrosoftConfig) {
    enabled.add("microsoft");
  }
  if (hasAppleConfig) {
    enabled.add("apple");
  }
  if (ssoLoginEnabled) {
    enabled.add("sso");
  }
  if (imapLoginEnabled) {
    enabled.add("imap");
  }
  if (hasOidcConfig) {
    enabled.add("oidc");
  }

  return enabled;
}
