-- CreateTable
CREATE TABLE IF NOT EXISTS "AdStudioRun" (
    "id" TEXT NOT NULL,
    "projectId" TEXT NOT NULL,
    "storyboardId" TEXT NOT NULL,
    "batchId" TEXT NOT NULL,
    "hookType" TEXT NOT NULL,
    "engine" TEXT NOT NULL,
    "planFromRunId" TEXT,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "step" TEXT,
    "progress" INTEGER NOT NULL DEFAULT 0,
    "input" JSONB NOT NULL,
    "plan" JSONB,
    "storyboardAB" JSONB,
    "estimate" JSONB,
    "review" JSONB,
    "metrics" JSONB,
    "autofix" JSONB,
    "log" JSONB,
    "estUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "actualUsd" DOUBLE PRECISION,
    "spendEntryId" TEXT,
    "finalMp4Url" TEXT,
    "posterUrl" TEXT,
    "error" TEXT,
    "cancelRequested" BOOLEAN NOT NULL DEFAULT false,
    "workerId" TEXT,
    "approvedAt" TIMESTAMP(3),
    "heartbeatAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AdStudioRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdStudioRun_projectId_createdAt_idx" ON "AdStudioRun"("projectId", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdStudioRun_status_createdAt_idx" ON "AdStudioRun"("status", "createdAt");

-- CreateIndex
CREATE INDEX IF NOT EXISTS "AdStudioRun_batchId_idx" ON "AdStudioRun"("batchId");

-- AddForeignKey (idempotent: environments synced with `db push` already have it)
DO $$ BEGIN
  ALTER TABLE "AdStudioRun" ADD CONSTRAINT "AdStudioRun_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
