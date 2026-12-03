-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "BookingStatus" ADD VALUE 'QUOTE_SENT';
ALTER TYPE "BookingStatus" ADD VALUE 'DECLINED';

-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "NotificationType" ADD VALUE 'BOOKING_REQUESTED';
ALTER TYPE "NotificationType" ADD VALUE 'BOOKING_QUOTE_SENT';
ALTER TYPE "NotificationType" ADD VALUE 'BOOKING_QUOTE_ACCEPTED';
ALTER TYPE "NotificationType" ADD VALUE 'BOOKING_DECLINED';

-- AlterTable
ALTER TABLE "bookings" ALTER COLUMN "totalAmount" DROP NOT NULL;
