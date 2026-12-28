-- CreateTable
CREATE TABLE "platform_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "commissionPercent" DOUBLE PRECISION NOT NULL DEFAULT 5,
    "minWithdrawalAmount" DOUBLE PRECISION NOT NULL DEFAULT 1000,
    "autoReleaseHours" INTEGER NOT NULL DEFAULT 48,
    "maintenanceMode" BOOLEAN NOT NULL DEFAULT false,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("id")
);
