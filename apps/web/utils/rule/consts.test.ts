import { describe, expect, it } from "vitest";
import { ActionType, SystemType } from "@/generated/prisma/enums";
import { getDefaultActions } from "@/utils/rule/consts";

describe("getDefaultActions", () => {
  // IMAP labels only exist in this app. Folders sort the mail everywhere.
  it.each([
    "imap",
    "microsoft",
  ])("sorts newsletters into a folder for %s", (provider) => {
    const actions = getDefaultActions(SystemType.NEWSLETTER, provider);

    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      type: ActionType.MOVE_FOLDER,
      folderName: "Newsletter",
    });
  });

  it("keeps mail that needs a reply in the inbox", () => {
    const types = getDefaultActions(SystemType.TO_REPLY, "imap").map(
      (action) => action.type,
    );

    expect(types).toContain(ActionType.LABEL);
    expect(types).not.toContain(ActionType.MOVE_FOLDER);
  });

  it("labels newsletters in Gmail", () => {
    const types = getDefaultActions(SystemType.NEWSLETTER, "google").map(
      (action) => action.type,
    );

    expect(types).toEqual([ActionType.LABEL]);
  });
});
