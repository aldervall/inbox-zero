import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockEnv } = vi.hoisted(() => ({
  mockEnv: {} as Record<string, string | boolean | undefined>,
}));
vi.mock("@/env", () => ({ env: mockEnv }));

import { getEnabledLoginProviders } from "./login-providers";

const allConfigured = {
  hasGoogleConfig: true,
  hasMicrosoftConfig: true,
  hasAppleConfig: true,
} as const;

describe("getEnabledLoginProviders", () => {
  beforeEach(() => {
    Object.assign(mockEnv, {
      IMAP_HOST: "imap.example.com",
      SMTP_HOST: "smtp.example.com",
      IMAP_LOGIN_ENABLED: true,
      OIDC_ISSUER_URL: "https://auth.example.com",
      OIDC_CLIENT_ID: "client",
      OIDC_CLIENT_SECRET: "secret",
    });
  });

  it("offers mailbox passwords unless they are turned off", () => {
    expect(getEnabledLoginProviders().has("imap")).toBe(true);
    mockEnv.IMAP_LOGIN_ENABLED = false;
    expect(getEnabledLoginProviders().has("imap")).toBe(false);
  });

  it.each([
    "OIDC_ISSUER_URL",
    "OIDC_CLIENT_ID",
    "OIDC_CLIENT_SECRET",
  ])("offers OIDC only when %s is set", (name) => {
    expect(getEnabledLoginProviders().has("oidc")).toBe(true);
    mockEnv[name] = undefined;
    expect(getEnabledLoginProviders().has("oidc")).toBe(false);
  });

  it("includes configured OAuth providers", () => {
    const result = getEnabledLoginProviders(allConfigured);
    expect(result.has("google")).toBe(true);
    expect(result.has("microsoft")).toBe(true);
    expect(result.has("apple")).toBe(true);
  });

  it("filters out unconfigured OAuth providers", () => {
    const result = getEnabledLoginProviders({
      hasGoogleConfig: false,
      hasMicrosoftConfig: false,
      hasAppleConfig: false,
    });
    expect(result.has("google")).toBe(false);
    expect(result.has("microsoft")).toBe(false);
    expect(result.has("apple")).toBe(false);
  });

  it("shows SSO only when enabled", () => {
    const on = getEnabledLoginProviders({
      hasGoogleConfig: false,
      hasMicrosoftConfig: false,
      hasAppleConfig: false,
      ssoLoginEnabled: true,
    });
    const off = getEnabledLoginProviders({
      hasGoogleConfig: false,
      hasMicrosoftConfig: false,
      hasAppleConfig: false,
      ssoLoginEnabled: false,
    });
    expect(on.has("sso")).toBe(true);
    expect(off.has("sso")).toBe(false);
  });
});
