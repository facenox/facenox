import { describe, expect, it } from 'vitest'
import { formatErrorMessage, isOfflineError, parseSyncError } from './syncErrorUtils'

describe('syncErrorUtils', () => {
  describe('isOfflineError', () => {
    it('detects fetch failed as an offline error', () => {
      expect(isOfflineError('fetch failed')).toBe(true)
      expect(isOfflineError('TypeError: fetch failed')).toBe(true)
    })

    it('detects network errors', () => {
      expect(isOfflineError('Network error: ECONNREFUSED 127.0.0.1:443')).toBe(true)
      expect(isOfflineError('getaddrinfo ENOTFOUND api.facenox.com')).toBe(true)
      expect(isOfflineError('No internet connection')).toBe(true)
      expect(isOfflineError('connect ETIMEDOUT')).toBe(true)
    })

    it('returns false for server-side business errors', () => {
      expect(isOfflineError('Invalid pairing token')).toBe(false)
      expect(isOfflineError('Unauthorized: 401')).toBe(false)
      expect(isOfflineError('Internal Server Error 500')).toBe(false)
      expect(isOfflineError(null)).toBe(false)
    })
  })

  describe('formatErrorMessage', () => {
    it('converts HTML dumps to friendly error message', () => {
      expect(formatErrorMessage('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>')).toBe(
        'The server returned an unexpected response. Check the server address in Cloud sync settings.'
      )
    })

    it('returns plain error as-is', () => {
      expect(formatErrorMessage('Device pairing was denied')).toBe('Device pairing was denied')
    })
  })

  describe('parseSyncError', () => {
    it('detects plan quota limits', () => {
      const parsed = parseSyncError('Plan limit exceeded: reached 150 (limit: 100)')
      expect(parsed.isPlanQuota).toBe(true)
      expect(parsed.currentPeople).toBe(150)
      expect(parsed.peopleLimit).toBe(100)
    })

    it('strips developer sync telemetry and simplifies timeout abort errors', () => {
      const parsed = parseSyncError(
        'Snapshot synced. Pulled 9 groups, 5 members. Imported 5 face templates. Face sync needs attention: The operation was aborted due to timeout'
      )
      expect(parsed.isPlanQuota).toBe(false)
      expect(parsed.title).toBe('Connection to Cloud timed out')
      expect(parsed.description).toContain('Cloud took too long to respond')
      expect(parsed.description).not.toContain('Snapshot synced')
      expect(parsed.technicalDetails).toBe('Face sync needs attention: The operation was aborted due to timeout')
    })

    it('classifies offline, auth, and generic failures clearly without saying Sync paused', () => {
      const offline = parseSyncError('TypeError: fetch failed')
      expect(offline.title).toBe('Offline')
      expect(offline.description).toContain('Attendance continues working locally')

      const auth = parseSyncError(
        'Upload failed: Unauthorized device token.. Remote metadata pull failed on page 1 (HTTP 401).'
      )
      expect(auth.isAuthError).toBe(true)
      expect(auth.title).toBe('Re-pair required')
      expect(auth.description).toContain('Unpair it and pair it again')
      expect(auth.technicalDetails).not.toContain('..')

      const unavailable = parseSyncError('This device is no longer paired or authorized.')
      expect(unavailable.isAuthError).toBe(true)
      expect(unavailable.title).toBe('Re-pair required')

      const generic = parseSyncError('Sync rejected: Server unavailable')
      expect(generic.isAuthError).toBe(false)
      expect(generic.title).toBe('Sync failed')
      expect(generic.description).toBe('Server unavailable')
    })
  })
})
