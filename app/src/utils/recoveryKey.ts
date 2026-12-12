/**
 * Utilities for Master Recovery Key generation and validation.
 */

const UNAMBIGUOUS_CHARS = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
export const LEGACY_DEFAULT_RECOVERY_KEY = 'FNX2-9843'

/**
 * Generates a clean, 8-character uppercase recovery key in XXXX-XXXX format.
 * Omits easily confused characters (0, O, 1, I, L).
 */
export function generateRecoveryKey(): string {
  const chars: string[] = []
  const acceptanceLimit = 256 - (256 % UNAMBIGUOUS_CHARS.length)

  while (chars.length < 8) {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8 - chars.length))
    for (const byte of bytes) {
      if (byte >= acceptanceLimit) continue
      chars.push(UNAMBIGUOUS_CHARS[byte % UNAMBIGUOUS_CHARS.length])
      if (chars.length === 8) break
    }
  }

  const key = chars.join('')
  return `${key.slice(0, 4)}-${key.slice(4)}`
}

/**
 * Normalizes a recovery key by removing whitespace, hyphens, and converting to uppercase.
 */
function normalizeRecoveryKey(key: string): string {
  return key
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
}

/**
 * Compares two recovery keys in a normalized format.
 */
export function compareRecoveryKeys(input: string, target: string): boolean {
  const normInput = normalizeRecoveryKey(input)
  const normTarget = normalizeRecoveryKey(target)
  return Boolean(normInput && normTarget && normInput === normTarget)
}
