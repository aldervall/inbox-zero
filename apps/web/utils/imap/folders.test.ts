import { expect, it } from "vitest";
import { resolveFolderRoles } from "@/utils/imap/folders";

const folder = (path: string, specialUse?: string) => ({
  path,
  name: path.split(".").at(-1) ?? path,
  specialUse: specialUse as string,
});

it("trusts the server's declared purpose over a folder's name", () => {
  const roles = resolveFolderRoles([
    folder("INBOX"),
    folder("INBOX.Trash"),
    folder("INBOX.Papperskorg", "\\Trash"),
    folder("INBOX.Skickat", "\\Sent"),
  ]);
  expect(Object.fromEntries(roles)).toEqual({
    INBOX: "INBOX",
    "INBOX.Papperskorg": "TRASH",
    "INBOX.Skickat": "SENT",
  });
});

it("falls back to common names and gives each role to one folder", () => {
  const roles = resolveFolderRoles([
    folder("Inbox"),
    folder("INBOX.Sent"),
    folder("INBOX.Sent Items"),
    folder("INBOX.spam"),
  ]);
  expect(Object.fromEntries(roles)).toEqual({
    Inbox: "INBOX",
    "INBOX.Sent": "SENT",
    "INBOX.spam": "SPAM",
  });
});
