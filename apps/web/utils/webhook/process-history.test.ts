import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";
import prisma from "@/utils/prisma";
import { processProviderHistory } from "@/utils/webhook/process-history";
import { processHistoryForUser as processGoogleHistoryForUser } from "@/utils/webhook/google/process-history";
import { processHistoryForUser as processOutlookHistoryForUser } from "@/utils/webhook/outlook/process-history";
import { getImapAccountForEmail } from "@/utils/email-account-client";
import { processNewImapMail } from "@/utils/imap/process-new-mail";
import { syncImapMailbox } from "@/utils/imap/sync";
import { backfillRecentOutlookMessages } from "@/utils/outlook/backfill-recent-messages";

vi.mock("@/utils/prisma", () => ({
  default: {
    emailAccount: {
      findUnique: vi.fn(),
    },
  },
}));
vi.mock("@/utils/webhook/google/process-history", () => ({
  processHistoryForUser: vi.fn(),
}));
vi.mock("@/utils/webhook/outlook/process-history", () => ({
  processHistoryForUser: vi.fn(),
}));
vi.mock("@/utils/outlook/backfill-recent-messages", () => ({
  backfillRecentOutlookMessages: vi.fn(),
}));
vi.mock("@/utils/email-account-client", () => ({
  getImapAccountForEmail: vi.fn(),
}));
vi.mock("@/utils/imap/sync", () => ({ syncImapMailbox: vi.fn() }));
vi.mock("@/utils/imap/process-new-mail", () => ({
  processNewImapMail: vi.fn(),
}));

describe("processProviderHistory", () => {
  it("syncs an IMAP mailbox before processing its new mail", async () => {
    vi.mocked(prisma.emailAccount.findUnique).mockResolvedValue({
      id: "email-account-id",
    } as any);
    vi.mocked(getImapAccountForEmail).mockResolvedValue({
      settings: { imap: { host: "imap.example.com" } },
    } as any);
    const steps: string[] = [];
    vi.mocked(syncImapMailbox).mockImplementation(async ({ mailboxId }) => {
      steps.push(`sync ${mailboxId}`);
    });
    vi.mocked(processNewImapMail).mockImplementation(
      async ({ emailAccountId }) => {
        steps.push(`process ${emailAccountId}`);
      },
    );

    await processProviderHistory({
      provider: "imap",
      emailAddress: "user@example.com",
      logger,
    });

    expect(steps).toEqual([
      "sync email-account-id",
      "process email-account-id",
    ]);
  });

  const logger = createTestLogger();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reconciles recent Outlook messages when no specific resource data is provided", async () => {
    vi.mocked(prisma.emailAccount.findUnique).mockResolvedValue({
      id: "email-account-id",
    } as any);
    vi.mocked(backfillRecentOutlookMessages).mockResolvedValue({
      processedCount: 2,
      candidateCount: 3,
    });

    await processProviderHistory({
      provider: "microsoft",
      emailAddress: "user@example.com",
      subscriptionId: "subscription-id",
      logger,
    });

    expect(backfillRecentOutlookMessages).toHaveBeenCalledWith(
      expect.objectContaining({
        emailAccountId: "email-account-id",
        emailAddress: "user@example.com",
        subscriptionId: "subscription-id",
        maxMessages: 100,
      }),
    );
    expect(processOutlookHistoryForUser).not.toHaveBeenCalled();
  });

  it("uses the direct Outlook history path when resource data is provided", async () => {
    await processProviderHistory({
      provider: "microsoft",
      emailAddress: "user@example.com",
      subscriptionId: "subscription-id",
      resourceData: {
        id: "message-id",
        conversationId: "thread-id",
      },
      logger,
    });

    expect(processOutlookHistoryForUser).toHaveBeenCalledWith({
      subscriptionId: "subscription-id",
      resourceData: {
        id: "message-id",
        conversationId: "thread-id",
      },
      logger,
    });
    expect(backfillRecentOutlookMessages).not.toHaveBeenCalled();
  });

  it("keeps the Google history path unchanged", async () => {
    await processProviderHistory({
      provider: "google",
      emailAddress: "user@example.com",
      historyId: 123,
      startHistoryId: 100,
      logger,
    });

    expect(processGoogleHistoryForUser).toHaveBeenCalledWith(
      {
        emailAddress: "user@example.com",
        historyId: 123,
      },
      {
        startHistoryId: "100",
      },
      logger,
    );
  });
});
