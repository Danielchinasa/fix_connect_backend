export const OAUTH_ONLY_PASSWORD_HASH = '!OAUTH_ONLY!';
export const DELETED_ACCOUNT_PASSWORD_HASH = '!ACCOUNT_DELETED!';
export const GOOGLE_PHONE_PREFIX = 'google_';

/**
 * Returns true when the stored passwordHash represents a real user-set password
 * rather than an OAuth-only or deleted-account sentinel.
 */
export function hasUsablePassword(
  passwordHash: string | null | undefined,
): boolean {
  return (
    typeof passwordHash === 'string' &&
    passwordHash.length > 0 &&
    !passwordHash.startsWith('!')
  );
}

/**
 * Masks internal placeholder phone numbers created for Google Sign-In accounts
 * so API clients receive an empty string instead of "google_<subId>".
 */
export function maskPlaceholderPhone(phone: string | null | undefined): string {
  if (!phone || phone.startsWith(GOOGLE_PHONE_PREFIX)) {
    return '';
  }
  return phone;
}
