const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

export function toMoneyNumber(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const num = Number(value);
  return Number.isFinite(num) ? Number(num.toFixed(2)) : 0;
}

/**
 * Normalizes Prisma Decimal fields on a Booking object into plain JSON numbers
 * so mobile clients receive consistent numeric values across all amount fields.
 */
export function serializeBooking<T extends Record<string, any>>(booking: T): T {
  if (!booking || typeof booking !== 'object') {
    return booking;
  }

  const copy: Record<string, any> = { ...booking };

  if ('laborAmount' in copy && copy.laborAmount !== undefined) {
    copy.laborAmount = toMoneyNumber(copy.laborAmount);
  }
  if ('materialsAmount' in copy && copy.materialsAmount !== undefined) {
    copy.materialsAmount = toMoneyNumber(copy.materialsAmount);
  }
  if ('depositAmount' in copy && copy.depositAmount !== undefined) {
    copy.depositAmount = toMoneyNumber(copy.depositAmount);
  }
  if ('balanceAmount' in copy && copy.balanceAmount !== undefined) {
    copy.balanceAmount = toMoneyNumber(copy.balanceAmount);
  }

  return copy as T;
}

function tokenizeName(raw: string): string[] {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

/**
 * Layer 1 Identity + Bank Name Match Gate:
 * Verifies that a resolved payout bank account name matches the artisan's
 * verified KYC identity (firstName & lastName, order-insensitive and tolerant
 * of middle names returned by Nigerian banking resolvers).
 */
export function doesBankAccountMatchIdentity(
  bankAccountName: string | null | undefined,
  firstName: string | null | undefined,
  lastName: string | null | undefined,
): boolean {
  if (!bankAccountName || !firstName || !lastName) return false;

  const bankTokens = new Set(tokenizeName(bankAccountName));
  if (bankTokens.size === 0) return false;

  const firstTokens = tokenizeName(firstName);
  const lastTokens = tokenizeName(lastName);
  if (firstTokens.length === 0 || lastTokens.length === 0) return false;

  const firstMatched = firstTokens.some((token) => bankTokens.has(token));
  const lastMatched = lastTokens.some((token) => bankTokens.has(token));

  return firstMatched && lastMatched;
}

/**
 * Layer 3 Material Proof Deadline:
 * Computes `min(scheduledDateTime, now + 6h)`.
 * Parses the start time from `timeSlot` (e.g. "09:00 - 11:00" or "14:30") onto
 * `scheduledDate`. If the scheduled date/time is already in the past at payment
 * time, falls back to `now + 6h` so the artisan gets a fair window to buy items.
 */
export function computeMaterialProofDeadline(
  scheduledDate: Date | string | null | undefined,
  timeSlot: string | null | undefined,
  now: Date = new Date(),
): Date {
  const sixHoursFromNow = new Date(now.getTime() + SIX_HOURS_MS);
  if (!scheduledDate) {
    return sixHoursFromNow;
  }

  const scheduled = new Date(scheduledDate);
  if (Number.isNaN(scheduled.getTime())) {
    return sixHoursFromNow;
  }

  if (timeSlot) {
    const match = /(\d{1,2}):(\d{2})/.exec(timeSlot);
    if (match) {
      const hours = Math.min(23, Math.max(0, parseInt(match[1], 10)));
      const minutes = Math.min(59, Math.max(0, parseInt(match[2], 10)));
      scheduled.setUTCHours(hours, minutes, 0, 0);
    }
  }

  if (scheduled.getTime() <= now.getTime()) {
    return sixHoursFromNow;
  }

  return scheduled.getTime() < sixHoursFromNow.getTime()
    ? scheduled
    : sixHoursFromNow;
}
