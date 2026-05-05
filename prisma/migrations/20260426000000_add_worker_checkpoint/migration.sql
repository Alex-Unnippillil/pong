-- CreateTable
CREATE TABLE "WorkerCheckpoint" (
    "worker" TEXT NOT NULL,
    "lastProcessedEndedAt" TIMESTAMP(3),
    "lastProcessedMatchId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WorkerCheckpoint_pkey" PRIMARY KEY ("worker")
);
