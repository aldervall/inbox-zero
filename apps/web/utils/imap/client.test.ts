import { describe, expect, it } from "vitest";
import { isAuthenticationFailure } from "@/utils/imap/client";

describe("isAuthenticationFailure", () => {
  it.each([
    ["AUTHENTICATIONFAILED"],
    [undefined],
  ])("takes a refusal with code %s for a wrong password", (serverResponseCode) => {
    const error = { authenticationFailed: true, serverResponseCode };
    expect(isAuthenticationFailure(error)).toBe(true);
  });

  // A wrong password erases the stored one, so an outage must not count as one.
  it.each([
    "UNAVAILABLE",
    "LIMIT",
    "INUSE",
    "SERVERBUG",
    "CONTACTADMIN",
  ])("keeps the password when the server answers %s", (serverResponseCode) => {
    const error = { authenticationFailed: true, serverResponseCode };
    expect(isAuthenticationFailure(error)).toBe(false);
  });
});
