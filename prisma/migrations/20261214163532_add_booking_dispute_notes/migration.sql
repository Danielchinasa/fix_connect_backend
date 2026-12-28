-- CreateTable
CREATE TABLE "booking_dispute_notes" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "authorId" TEXT,
    "note" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "booking_dispute_notes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "booking_dispute_notes_bookingId_createdAt_idx" ON "booking_dispute_notes"("bookingId", "createdAt");

-- AddForeignKey
ALTER TABLE "booking_dispute_notes" ADD CONSTRAINT "booking_dispute_notes_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "bookings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "booking_dispute_notes" ADD CONSTRAINT "booking_dispute_notes_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
