-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'DEPOSIT_RELEASED';
ALTER TYPE "NotificationType" ADD VALUE 'MATERIAL_PROOF_UPLOADED';
ALTER TYPE "NotificationType" ADD VALUE 'MATERIAL_PROOF_OVERDUE';
ALTER TYPE "NotificationType" ADD VALUE 'PROTECTION_CLAIM_OPENED';
ALTER TYPE "NotificationType" ADD VALUE 'PROTECTION_CLAIM_UPDATED';

-- CreateEnum
CREATE TYPE "DepositStatus" AS ENUM ('NONE', 'PENDING', 'RELEASED', 'REFUNDED', 'PROTECTION_CLAIMED');

-- CreateEnum
CREATE TYPE "ProtectionClaimStatus" AS ENUM ('NONE', 'UNDER_REVIEW', 'APPROVED', 'REFUNDED', 'REJECTED');

-- CreateEnum
CREATE TYPE "WalletLedgerEntryType" AS ENUM ('DEPOSIT_RELEASE', 'COMPLETION_RELEASE', 'PROTECTION_CLAWBACK', 'ADMIN_ADJUSTMENT');

-- CreateEnum
CREATE TYPE "ProtectionReserveEntryType" AS ENUM ('FEE_ALLOCATION', 'CLAIM_PAYOUT', 'CLAWBACK_RECOVERY', 'ADMIN_TOPUP');

-- AlterTable
ALTER TABLE "artisan_profiles" ADD COLUMN     "withdrawalsHeld" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "withdrawalsHoldReason" TEXT;

-- AlterTable
ALTER TABLE "artisan_bank_accounts" ADD COLUMN     "blacklistReason" TEXT,
ADD COLUMN     "blacklistedAt" TIMESTAMP(3),
ADD COLUMN     "isBlacklisted" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "artisan_kyc" ADD COLUMN     "fraudFlagReason" TEXT,
ADD COLUMN     "fraudFlaggedAt" TIMESTAMP(3),
ADD COLUMN     "isFlaggedForFraud" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "bookings" ADD COLUMN     "allowCustomerMaterials" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "balanceAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "customerProvidesMaterials" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "depositAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "depositPercent" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "depositReleasedAt" TIMESTAMP(3),
ADD COLUMN     "depositStatus" "DepositStatus" NOT NULL DEFAULT 'NONE',
ADD COLUMN     "escrowProtected" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "laborAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "materialProofDeadline" TIMESTAMP(3),
ADD COLUMN     "materialProofNote" TEXT,
ADD COLUMN     "materialProofReminderSentAt" TIMESTAMP(3),
ADD COLUMN     "materialProofUrls" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN     "materialsAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
ADD COLUMN     "materialsDescription" TEXT,
ADD COLUMN     "protectionClaimReason" TEXT,
ADD COLUMN     "protectionClaimStatus" "ProtectionClaimStatus" NOT NULL DEFAULT 'NONE';

-- CreateTable
CREATE TABLE "artisan_wallet_ledger" (
    "id" TEXT NOT NULL,
    "artisanProfileId" TEXT NOT NULL,
    "bookingId" TEXT,
    "type" "WalletLedgerEntryType" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "artisan_wallet_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "protection_reserve_ledger" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT,
    "type" "ProtectionReserveEntryType" NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "protection_reserve_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "fraud_blacklist" (
    "id" TEXT NOT NULL,
    "artisanProfileId" TEXT,
    "bookingId" TEXT,
    "identifierType" TEXT NOT NULL,
    "identifierValue" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "fraud_blacklist_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "artisan_wallet_ledger_idempotencyKey_key" ON "artisan_wallet_ledger"("idempotencyKey");

-- CreateIndex
CREATE INDEX "artisan_wallet_ledger_artisanProfileId_createdAt_idx" ON "artisan_wallet_ledger"("artisanProfileId", "createdAt" DESC);

-- CreateIndex
CREATE INDEX "artisan_wallet_ledger_bookingId_idx" ON "artisan_wallet_ledger"("bookingId");

-- CreateIndex
CREATE UNIQUE INDEX "protection_reserve_ledger_idempotencyKey_key" ON "protection_reserve_ledger"("idempotencyKey");

-- CreateIndex
CREATE INDEX "protection_reserve_ledger_createdAt_idx" ON "protection_reserve_ledger"("createdAt" DESC);

-- CreateIndex
CREATE INDEX "protection_reserve_ledger_bookingId_idx" ON "protection_reserve_ledger"("bookingId");

-- CreateIndex
CREATE INDEX "fraud_blacklist_identifierType_identifierValue_idx" ON "fraud_blacklist"("identifierType", "identifierValue");

-- CreateIndex
CREATE UNIQUE INDEX "fraud_blacklist_identifierType_identifierValue_key" ON "fraud_blacklist"("identifierType", "identifierValue");

-- AddForeignKey
ALTER TABLE "artisan_wallet_ledger" ADD CONSTRAINT "artisan_wallet_ledger_artisanProfileId_fkey" FOREIGN KEY ("artisanProfileId") REFERENCES "artisan_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "artisan_wallet_ledger" ADD CONSTRAINT "artisan_wallet_ledger_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "protection_reserve_ledger" ADD CONSTRAINT "protection_reserve_ledger_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE SET NULL ON UPDATE CASCADE;
