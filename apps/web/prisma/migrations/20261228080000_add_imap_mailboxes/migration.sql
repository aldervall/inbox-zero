-- CreateTable
CREATE TABLE "ImapMailbox" (
    "emailAccountId" TEXT NOT NULL,
    "revision" BIGINT NOT NULL DEFAULT 0,
    "initializedAt" TIMESTAMP(3),
    "lastSyncedAt" TIMESTAMP(3),

    CONSTRAINT "ImapMailbox_pkey" PRIMARY KEY ("emailAccountId")
);

-- CreateTable
CREATE TABLE "ImapFolder" (
    "id" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "delimiter" TEXT,
    "role" TEXT,
    "uidValidity" BIGINT NOT NULL,
    "syncState" TEXT,
    "mailboxId" TEXT NOT NULL,

    CONSTRAINT "ImapFolder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImapMessage" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revision" BIGINT NOT NULL DEFAULT 0,
    "threadId" TEXT NOT NULL,
    "uid" BIGINT,
    "rfc822MessageId" TEXT,
    "inReplyTo" TEXT,
    "references" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "subject" TEXT NOT NULL DEFAULT '',
    "from" TEXT NOT NULL DEFAULT '',
    "to" TEXT NOT NULL DEFAULT '',
    "cc" TEXT,
    "bcc" TEXT,
    "replyTo" TEXT,
    "dateHeader" TEXT,
    "listUnsubscribe" TEXT,
    "listUnsubscribePost" TEXT,
    "snippet" TEXT NOT NULL DEFAULT '',
    "internalDate" TIMESTAMP(3) NOT NULL,
    "size" INTEGER NOT NULL DEFAULT 0,
    "seen" BOOLEAN NOT NULL DEFAULT false,
    "flagged" BOOLEAN NOT NULL DEFAULT false,
    "draft" BOOLEAN NOT NULL DEFAULT false,
    "hasAttachment" BOOLEAN NOT NULL DEFAULT false,
    "labelIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "processedAt" TIMESTAMP(3),
    "deletedAt" TIMESTAMP(3),
    "mailboxId" TEXT NOT NULL,
    "folderId" TEXT,

    CONSTRAINT "ImapMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ImapLabel" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "name" TEXT NOT NULL,
    "backgroundColor" TEXT,
    "textColor" TEXT,
    "mailboxId" TEXT NOT NULL,

    CONSTRAINT "ImapLabel_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ImapFolder_mailboxId_path_key" ON "ImapFolder"("mailboxId", "path");

-- CreateIndex
CREATE INDEX "ImapMessage_mailboxId_revision_idx" ON "ImapMessage"("mailboxId", "revision");

-- CreateIndex
CREATE INDEX "ImapMessage_mailboxId_threadId_idx" ON "ImapMessage"("mailboxId", "threadId");

-- CreateIndex
CREATE INDEX "ImapMessage_mailboxId_rfc822MessageId_idx" ON "ImapMessage"("mailboxId", "rfc822MessageId");

-- CreateIndex
CREATE INDEX "ImapMessage_mailboxId_internalDate_idx" ON "ImapMessage"("mailboxId", "internalDate");

-- CreateIndex
CREATE UNIQUE INDEX "ImapMessage_folderId_uid_key" ON "ImapMessage"("folderId", "uid");

-- CreateIndex
CREATE UNIQUE INDEX "ImapLabel_mailboxId_name_key" ON "ImapLabel"("mailboxId", "name");

-- AddForeignKey
ALTER TABLE "ImapMailbox" ADD CONSTRAINT "ImapMailbox_emailAccountId_fkey" FOREIGN KEY ("emailAccountId") REFERENCES "EmailAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImapFolder" ADD CONSTRAINT "ImapFolder_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "ImapMailbox"("emailAccountId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImapMessage" ADD CONSTRAINT "ImapMessage_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "ImapMailbox"("emailAccountId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImapMessage" ADD CONSTRAINT "ImapMessage_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "ImapFolder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImapLabel" ADD CONSTRAINT "ImapLabel_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "ImapMailbox"("emailAccountId") ON DELETE CASCADE ON UPDATE CASCADE;


-- Every insert or change of a message takes the next revision of its mailbox.
-- Updating the mailbox row holds its lock until commit, so revisions become
-- visible in order and a reader paging by revision cannot skip a late commit.
CREATE FUNCTION set_imap_message_revision() RETURNS trigger AS $$
BEGIN
  UPDATE "ImapMailbox"
  SET "revision" = "revision" + 1
  WHERE "emailAccountId" = NEW."mailboxId"
  RETURNING "revision" INTO NEW."revision";
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Each row change also locks its mailbox. Taking one lock before any row keeps
-- two statements from each holding a row that the other is waiting for.
CREATE FUNCTION lock_imap_message_changes() RETURNS trigger AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('ImapMessage'));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ImapMessage_change_lock"
BEFORE INSERT OR UPDATE ON "ImapMessage"
FOR EACH STATEMENT EXECUTE FUNCTION lock_imap_message_changes();

CREATE TRIGGER "ImapMessage_revision_insert"
BEFORE INSERT ON "ImapMessage"
FOR EACH ROW EXECUTE FUNCTION set_imap_message_revision();

-- processedAt and uid are bookkeeping that clients never see.
CREATE TRIGGER "ImapMessage_revision_update"
BEFORE UPDATE OF "folderId", "seen", "flagged", "draft", "labelIds", "deletedAt", "threadId" ON "ImapMessage"
FOR EACH ROW EXECUTE FUNCTION set_imap_message_revision();

-- CreateTable
CREATE TABLE "ImapFilter" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "from" TEXT NOT NULL,
    "archive" BOOLEAN NOT NULL DEFAULT false,
    "mailboxId" TEXT NOT NULL,
    "labelId" TEXT,

    CONSTRAINT "ImapFilter_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ImapFilter_mailboxId_idx" ON "ImapFilter"("mailboxId");

-- CreateIndex
CREATE INDEX "ImapFilter_labelId_idx" ON "ImapFilter"("labelId");

-- AddForeignKey
ALTER TABLE "ImapFilter" ADD CONSTRAINT "ImapFilter_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "ImapMailbox"("emailAccountId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ImapFilter" ADD CONSTRAINT "ImapFilter_labelId_fkey" FOREIGN KEY ("labelId") REFERENCES "ImapLabel"("id") ON DELETE SET NULL ON UPDATE CASCADE;
