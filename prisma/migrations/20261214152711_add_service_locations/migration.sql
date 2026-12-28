-- CreateTable
CREATE TABLE "service_locations" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "state" TEXT NOT NULL,
    "country" TEXT NOT NULL DEFAULT 'Nigeria',
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "service_locations_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "service_locations_isActive_name_idx" ON "service_locations"("isActive", "name");

-- CreateIndex
CREATE UNIQUE INDEX "service_locations_name_state_country_key" ON "service_locations"("name", "state", "country");
