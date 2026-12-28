import { Prisma } from '@prisma/client';

const REDACTED = '[REDACTED]';
const MAX_DEPTH = 5;
const MAX_STRING_LENGTH = 500;
const MAX_ARRAY_LENGTH = 20;

const SENSITIVE_KEY_PATTERNS = [
  /pass(word)?/i,
  /token/i,
  /secret/i,
  /authorization/i,
  /cookie/i,
  /otp/i,
  /^code$/i,
  /cvv/i,
  /card(number)?/i,
  /pin/i,
  /privatekey/i,
  /apikey/i,
  /signature/i,
  /hash/i,
];

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === 'string') {
    return value.length > MAX_STRING_LENGTH
      ? `${value.slice(0, MAX_STRING_LENGTH)}…`
      : value;
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (depth >= MAX_DEPTH) {
    return '[TRUNCATED]';
  }

  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ARRAY_LENGTH)
      .map((item) => sanitizeValue(item, depth + 1));
  }

  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry === undefined) continue;
      if (isSensitiveKey(key)) {
        out[key] = REDACTED;
      } else {
        out[key] = sanitizeValue(entry, depth + 1);
      }
    }
    return out;
  }

  return String(value);
}

/**
 * Recursively strips/redacts credentials, tokens, OTPs, and oversized payloads
 * so audit metadata is safe for storage and admin inspection.
 */
export function sanitizeAuditMetadata(
  input: Record<string, unknown> | null | undefined,
): Prisma.InputJsonValue | undefined {
  if (!input || Object.keys(input).length === 0) {
    return undefined;
  }
  return sanitizeValue(input, 0) as Prisma.InputJsonValue;
}
