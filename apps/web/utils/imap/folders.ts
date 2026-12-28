import type { ListResponse } from "imapflow";
import type { OutlookSystemFolder } from "@/utils/outlook/folders";

const ROLE_BY_SPECIAL_USE: Record<string, OutlookSystemFolder> = {
  "\\Inbox": "INBOX",
  "\\Drafts": "DRAFT",
  "\\Sent": "SENT",
  "\\Archive": "ARCHIVE",
  "\\Trash": "TRASH",
  "\\Junk": "SPAM",
};

// For servers that do not advertise which folder has which purpose.
const ROLE_BY_NAME: Record<string, OutlookSystemFolder> = {
  drafts: "DRAFT",
  sent: "SENT",
  "sent items": "SENT",
  "sent messages": "SENT",
  archive: "ARCHIVE",
  archives: "ARCHIVE",
  trash: "TRASH",
  "deleted items": "TRASH",
  "deleted messages": "TRASH",
  junk: "SPAM",
  "junk e-mail": "SPAM",
  spam: "SPAM",
};

export const DEFAULT_FOLDER_NAME: Record<
  Exclude<OutlookSystemFolder, "INBOX">,
  string
> = {
  DRAFT: "Drafts",
  SENT: "Sent",
  ARCHIVE: "Archive",
  TRASH: "Trash",
  SPAM: "Junk",
};

/** Maps folder paths to their purpose, giving each purpose at most one folder. */
export function resolveFolderRoles(
  folders: Pick<ListResponse, "path" | "name" | "specialUse">[],
): Map<string, OutlookSystemFolder> {
  const roles = new Map<string, OutlookSystemFolder>();
  const taken = new Set<OutlookSystemFolder>();
  const assign = (path: string, role: OutlookSystemFolder | undefined) => {
    if (!role || taken.has(role) || roles.has(path)) return;
    roles.set(path, role);
    taken.add(role);
  };

  for (const folder of folders) {
    if (folder.path.toUpperCase() === "INBOX") assign(folder.path, "INBOX");
  }
  for (const folder of folders) {
    assign(folder.path, ROLE_BY_SPECIAL_USE[folder.specialUse ?? ""]);
  }
  for (const folder of folders) {
    assign(folder.path, ROLE_BY_NAME[folder.name.toLowerCase()]);
  }
  return roles;
}
