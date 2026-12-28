import { after, NextResponse } from "next/server";
import { z } from "zod";
import { processNewImapMail } from "@/utils/imap/process-new-mail";
import { isValidInternalApiKey } from "@/utils/internal-api";
import { runWithBackgroundLoggerFlush } from "@/utils/logger-flush";
import { withError } from "@/utils/middleware";

export const maxDuration = 300;

const bodySchema = z.object({ emailAccountId: z.string().min(1) });

// Called by our own IMAP watcher, which has no request to run automation in.
export const POST = withError("imap/webhook", async (request) => {
  if (!isValidInternalApiKey(request.headers, request.logger)) {
    return NextResponse.json({ error: "Invalid API key" }, { status: 401 });
  }
  const { emailAccountId } = bodySchema.parse(await request.json());
  const logger = request.logger.with({ emailAccountId });

  after(() =>
    runWithBackgroundLoggerFlush({
      logger,
      task: () =>
        processNewImapMail({ emailAccountId, logger }).catch((error) =>
          logger.error("Failed to process new IMAP mail", { error }),
        ),
      extra: { url: "/api/imap/webhook" },
    }),
  );
  return NextResponse.json({ ok: true });
});
