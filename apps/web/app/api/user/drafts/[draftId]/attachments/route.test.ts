import { EMAIL_ATTACHMENT_LIMITS } from "@inboxzero/email-editor/core";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { EMAIL_ACCOUNT_HEADER } from "@/utils/config";
import { DRAFT_ATTACHMENT_DIRECT_UPLOAD_LIMIT_BYTES } from "@/utils/email/draft-attachment-upload";
import { POST } from "./route";

const createEmailProvider = vi.hoisted(() => vi.fn());
const authMock = vi.hoisted(() => vi.fn());

vi.mock("@/utils/email/provider", () => ({ createEmailProvider }));
vi.mock("@/utils/auth", () => ({ auth: authMock }));
vi.mock("@/utils/redis/account-validation", () => ({
  getEmailAccount: vi.fn(async () => "developer@example.com"),
}));
vi.mock("@/utils/prisma");

const LARGE_SIZE = DRAFT_ATTACHMENT_DIRECT_UPLOAD_LIMIT_BYTES;
const addDraftAttachment = vi.fn();

describe("POST /api/user/drafts/[draftId]/attachments", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authMock.mockResolvedValue({ user: { id: "user-1" } });
    prisma.emailAccount.findUnique.mockResolvedValue({
      id: "account-1",
      account: { provider: "imap" },
    } as never);
    createEmailProvider.mockResolvedValue({ name: "imap", addDraftAttachment });
    addDraftAttachment.mockResolvedValue({ attachmentId: "file-1" });
  });

  it("adds an IMAP file up to the composer's own limit", async () => {
    const size = EMAIL_ATTACHMENT_LIMITS.maxFileBytes;
    const response = await add({ size });
    expect(response.status).toBe(200);
    expect(addDraftAttachment.mock.calls[0]![1].content).toHaveLength(size);
  });

  it("keeps the platform limit for other providers", async () => {
    createEmailProvider.mockResolvedValue({
      name: "google",
      addDraftAttachment,
    });
    const response = await add({ size: LARGE_SIZE });
    expect(response.status).toBe(400);
    expect(addDraftAttachment).not.toHaveBeenCalled();
  });

  it("rejects a file above the composer's limit", async () => {
    const response = await add({
      size: EMAIL_ATTACHMENT_LIMITS.maxFileBytes + 1,
    });
    expect(response.status).toBe(400);
    expect(addDraftAttachment).not.toHaveBeenCalled();
  });

  it("stops reading a body that is larger than it claims", async () => {
    const pull = vi.fn((controller: ReadableStreamDefaultController) =>
      controller.enqueue(new Uint8Array(64 * 1024)),
    );
    const response = await add({
      size: LARGE_SIZE,
      body: new ReadableStream({ pull }),
    });
    expect(response.status).toBe(400);
    expect(pull.mock.calls.length).toBeLessThan(60);
    expect(addDraftAttachment).not.toHaveBeenCalled();
  });

  it("refuses an account the user does not own", async () => {
    prisma.emailAccount.findUnique.mockResolvedValue(null);
    const response = await add({ size: 10 });
    expect(response.status).toBe(404);
    expect(createEmailProvider).not.toHaveBeenCalled();
  });
});

function add({ size, body }: { size: number; body?: ReadableStream }) {
  const params = new URLSearchParams({
    id: "file-1",
    filename: "report.pdf",
    mimeType: "application/pdf",
    size: String(size),
    disposition: "attachment",
  });
  return POST(
    new NextRequest(
      `http://127.0.0.1/api/user/drafts/draft-1/attachments?${params}`,
      {
        method: "POST",
        headers: {
          cookie: "better-auth.session_token=session",
          "content-length": String(size),
          [EMAIL_ACCOUNT_HEADER]: "account-1",
        },
        body: body ?? new Uint8Array(size),
        duplex: "half",
      },
    ),
    { params: Promise.resolve({ draftId: "draft-1" }) },
  );
}
