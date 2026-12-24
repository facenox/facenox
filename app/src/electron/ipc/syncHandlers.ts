import { ipcMain, dialog } from 'electron'
import fs from 'node:fs/promises'
import crypto from 'node:crypto'

import { backendService } from '../backendService.js'
import { withLocalBackendHeaders } from '../localBackendScope.js'
import { syncManager } from '../managers/BackgroundSyncManager.js'
import {
  DirectoryOriginMismatchError,
  parseRetryAfterSeconds,
  reversePairingSession
} from '../managers/reversePairingSession.js'
import { clearLocalSyncMetadata, clearRemoteConnection } from '../managers/syncConnectionState.js'
import { getSecret, persistentStore, requireSecretStorage, setSecret } from '../persistentStore.js'
import { getCurrentVersion } from '../updater.js'
import { state } from '../State.js'
import {
  DEFAULT_REMOTE_BASE_URL,
  DEFAULT_SYNC_INTERVAL_MINUTES,
  OFFICIAL_REMOTE_BASE_URL,
  isOfficialCloudUrl
} from '../../services/syncDefaults.js'

function authHeaders(extra: Record<string, string> = {}) {
  const token = backendService.getToken()
  return withLocalBackendHeaders(token ? { 'X-Facenox-Token': token, ...extra } : { ...extra })
}

function normalizeRemoteBaseUrl(value: string): string {
  let url = value.trim()
  if (!url) return ''

  url = url.replace(/^\/+/, '')

  if (!/^https?:\/\//i.test(url)) {
    const isLocal = /^(localhost|127\.0\.0\.1|192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[0-1]))/i.test(url)
    url = (isLocal ? 'http://' : 'https://') + url
  }
  url = url.replace(/^(https?:\/\/)\/+/, '$1')
  url = url.replace(/\/+$/, '')
  return url
}

function resolveRemoteBaseUrl(value: string): string {
  const normalized = normalizeRemoteBaseUrl(value)
  if (!normalized) {
    return OFFICIAL_REMOTE_BASE_URL
  }
  return normalized
}

const DIRECT_PAIRING_ATTEMPT = 'sync.directPairingAttempt'
const PAIRING_ATTEMPT_LIFETIME_MS = 24 * 60 * 60 * 1000

async function getDirectPairingRecoveryKey(remoteBaseUrl: string, pairingCode: string) {
  const identity = crypto
    .createHash('sha256')
    .update(JSON.stringify([remoteBaseUrl, pairingCode]))
    .digest('hex')
  const stored = await getSecret(DIRECT_PAIRING_ATTEMPT)
  if (typeof stored === 'string' && stored) {
    const attempt = JSON.parse(stored) as { identity: string; key: string; expiresAt: number }
    if (attempt.identity === identity && attempt.expiresAt > Date.now()) return attempt.key
  }

  const key = crypto.randomBytes(32).toString('hex')
  await setSecret(
    DIRECT_PAIRING_ATTEMPT,
    JSON.stringify({
      identity,
      key,
      expiresAt: Date.now() + PAIRING_ATTEMPT_LIFETIME_MS
    })
  )
  return key
}

async function getRemoteSyncStatus() {
  const remoteBaseUrl = resolveRemoteBaseUrl((persistentStore.get('sync.remoteBaseUrl') as string) || '')
  const organizationId = (persistentStore.get('sync.organizationId') as string) || ''
  const organizationName = (persistentStore.get('sync.organizationName') as string) || ''
  const siteId = (persistentStore.get('sync.siteId') as string) || ''
  const siteName = (persistentStore.get('sync.siteName') as string) || ''
  const deviceId = (persistentStore.get('sync.deviceId') as string) || ''
  const deviceName = (persistentStore.get('sync.deviceName') as string) || ''
  let deviceToken = ''
  let credentialError: string | null = null
  try {
    deviceToken = (await getSecret('sync.deviceToken')) || ''
  } catch (error) {
    credentialError = error instanceof Error ? error.message : 'Cloud credentials are unavailable.'
  }
  const enabled = Boolean(persistentStore.get('sync.enabled'))
  const intervalMinutes = (persistentStore.get('sync.intervalMinutes') as number) || DEFAULT_SYNC_INTERVAL_MINUTES
  const lastSyncedAt = (persistentStore.get('sync.lastSyncedAt') as string | null) || null
  const lastSyncStatus = ((persistentStore.get('sync.lastSyncStatus') as 'idle' | 'success' | 'error' | undefined) ??
    'idle') as 'idle' | 'success' | 'error'
  const lastSyncMessage = (persistentStore.get('sync.lastSyncMessage') as string | null) || null
  const paired = Boolean(organizationId && siteId && deviceId)
  const forceLiveness = persistentStore.get('sync.policy.forceLiveness')
  const storedAuditLimit = persistentStore.get('sync.policy.auditLogExportLimit')
  const storedOrgSlug = persistentStore.get('sync.policy.organizationSlug')
  const deferredMemberIds = persistentStore.get('sync.deferredMemberIds')
  const deferredQuotaSummary = persistentStore.get('sync.deferredQuotaSummary') as
    { currentPeople?: number; peopleLimit?: number } | undefined

  return {
    credentialError,
    forceLiveness: paired && forceLiveness === true,
    policyReady: !paired || typeof forceLiveness === 'boolean',
    organizationSlug: paired && typeof storedOrgSlug === 'string' && storedOrgSlug ? storedOrgSlug : null,
    allowAutoExport: paired && persistentStore.get('sync.policy.allowAutoExport') === true,
    auditLogExportLimit:
      paired && typeof storedAuditLimit === 'number' ?
        storedAuditLimit < 0 ?
          null
        : storedAuditLimit
      : 100,
    policyOverrides:
      paired ?
        {
          trackCheckout: persistentStore.get('sync.policy.trackCheckout') as boolean | undefined,
          lateThresholdEnabled: persistentStore.get('sync.policy.lateThresholdEnabled') as boolean | undefined,
          lateThresholdMinutes: persistentStore.get('sync.policy.lateThresholdMinutes') as number | undefined,
          attendanceCooldownSeconds: persistentStore.get('sync.policy.attendanceCooldownSeconds') as number | undefined,
          minCheckoutDelayMinutes: persistentStore.get('sync.policy.minCheckoutDelayMinutes') as number | undefined,
          dataRetentionDays: persistentStore.get('sync.policy.dataRetentionDays') as number | undefined,
          peopleLimit: persistentStore.get('sync.policy.peopleLimit') as number | undefined
        }
      : {},
    enabled,
    remoteBaseUrl,
    organizationId,
    organizationName,
    siteId,
    siteName,
    deviceId,
    deviceName,
    intervalMinutes,
    lastSyncedAt,
    lastSyncStatus: credentialError ? ('error' as const) : lastSyncStatus,
    lastSyncMessage: credentialError ?? lastSyncMessage,
    allowKioskDirectoryManagement: persistentStore.get('sync.policy.allowKioskDirectoryManagement') !== false,
    deferredMembersCount: Array.isArray(deferredMemberIds) ? deferredMemberIds.length : 0,
    deferredQuota:
      (
        deferredQuotaSummary &&
        typeof deferredQuotaSummary.currentPeople === 'number' &&
        typeof deferredQuotaSummary.peopleLimit === 'number'
      ) ?
        {
          currentPeople: deferredQuotaSummary.currentPeople,
          peopleLimit: deferredQuotaSummary.peopleLimit
        }
      : undefined,
    connected: Boolean(remoteBaseUrl && organizationId && siteId && deviceId && deviceToken),
    wasEverPaired: Boolean(persistentStore.get('sync.dataOrigin'))
  }
}

async function readBackendErrorMessage(response: Response, fallback: string): Promise<string> {
  const raw = await response.text().catch(() => '')
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw) as { detail?: unknown; error?: unknown; message?: unknown }
    const detail = parsed.detail ?? parsed.error ?? parsed.message
    if (typeof detail === 'string' && detail.trim()) return detail.trim()
  } catch {
    const trimmed = raw.trim()
    if (trimmed && trimmed.length < 200 && !trimmed.startsWith('<')) return trimmed
  }
  return fallback
}

async function unpairRemoteCredential(
  remoteBaseUrl: string,
  payload: { deviceToken?: unknown; deviceId?: unknown }
): Promise<void> {
  if (!payload.deviceToken || !payload.deviceId) return
  await fetch(`${remoteBaseUrl}/api/device/unpair`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${String(payload.deviceToken)}`
    },
    body: JSON.stringify({ device_id: String(payload.deviceId) }),
    signal: AbortSignal.timeout(5000)
  }).catch(() => undefined)
}

export async function discardPendingPairingMismatch(): Promise<void> {
  await reversePairingSession.discardPendingMismatch(async (entry) => {
    await unpairRemoteCredential(entry.remoteBaseUrl, entry.payload)
  })
}

async function validatePairingDestination(remoteBaseUrl: string, deviceName: string, payload: Record<string, unknown>) {
  if ((await getRemoteSyncStatus()).connected) throw new Error('Disconnect the current device before pairing again.')
  const origin = persistentStore.get('sync.dataOrigin') as
    { organizationId: string; siteId: string; remoteBaseUrl: string } | undefined
  if (
    origin &&
    (origin.organizationId !== payload.organizationId ||
      origin.siteId !== payload.siteId ||
      origin.remoteBaseUrl !== remoteBaseUrl)
  ) {
    const response = await fetch(`${backendService.getUrl()}/attendance/export`, {
      method: 'POST',
      headers: authHeaders(),
      signal: AbortSignal.timeout(30000)
    })
    if (!response.ok) throw new Error('Could not verify the local directory before pairing.')
    const data = (await response.json()) as Record<string, unknown[]>
    if (['groups', 'members', 'records', 'sessions'].some((key) => data[key]?.length)) {
      const previous = reversePairingSession.replacePendingMismatch({
        remoteBaseUrl,
        deviceName,
        payload
      })
      if (previous && previous.payload.deviceId !== payload.deviceId) {
        void unpairRemoteCredential(previous.remoteBaseUrl, previous.payload)
      }
      throw new DirectoryOriginMismatchError()
    }
  }
}

async function finalizeDevicePairing(remoteBaseUrl: string, deviceName: string, payload: Record<string, unknown>) {
  await validatePairingDestination(remoteBaseUrl, deviceName, payload)
  const previousOrigin = persistentStore.get('sync.dataOrigin')

  try {
    persistentStore.set('sync.remoteBaseUrl', remoteBaseUrl)
    persistentStore.set('sync.organizationId', String(payload.organizationId ?? ''))
    persistentStore.set('sync.organizationName', String(payload.organizationName ?? ''))
    persistentStore.set('sync.siteId', String(payload.siteId ?? ''))
    persistentStore.set('sync.siteName', String(payload.siteName ?? ''))
    persistentStore.set('sync.deviceId', String(payload.deviceId ?? ''))
    persistentStore.set('sync.deviceName', deviceName)
    await setSecret('sync.deviceToken', String(payload.deviceToken ?? ''))
    await setSecret('sync.encryptionKey', String(payload.encryptionKey ?? ''))
    persistentStore.set('sync.enabled', true)
    persistentStore.set('sync.lastSyncedAt', null)
    persistentStore.set('sync.lastSyncStatus', 'idle')
    persistentStore.set('sync.lastSyncMessage', 'Device connected. Starting initial sync…')

    const assignUrl = `${backendService.getUrl()}/attendance/groups/assign-org-id`
    const assignResponse = await fetch(assignUrl, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      signal: AbortSignal.timeout(10000)
    })
    if (!assignResponse.ok) {
      throw new Error(`Could not assign the local directory (HTTP ${assignResponse.status}).`)
    }
    const assignCounts = await assignResponse.json()
    console.log('[Sync] Successfully assigned organization ID to offline records:', assignCounts)

    persistentStore.set('sync.dataOrigin', {
      organizationId: payload.organizationId,
      siteId: payload.siteId,
      remoteBaseUrl
    })
  } catch (err) {
    clearRemoteConnection()
    reversePairingSession.invalidate()
    if (previousOrigin !== undefined) {
      persistentStore.set('sync.dataOrigin', previousOrigin)
    } else {
      persistentStore.delete('sync.dataOrigin')
    }
    if (!(err instanceof DirectoryOriginMismatchError)) {
      await unpairRemoteCredential(remoteBaseUrl, payload)
    }
    throw err
  }
}

async function completePendingMismatchPairing(expectedRemoteBaseUrl: string) {
  const pending = reversePairingSession.takePendingMismatch(expectedRemoteBaseUrl)
  if (!pending) return null

  try {
    await finalizeDevicePairing(pending.remoteBaseUrl, pending.deviceName, pending.payload)
  } catch (err) {
    await unpairRemoteCredential(pending.remoteBaseUrl, pending.payload)
    throw err
  }

  reversePairingSession.invalidate({ clearCooldown: true, remoteBaseUrl: pending.remoteBaseUrl })
  await syncManager.start({ skipCatchUp: true })
  const initialSyncResult = await syncManager.performSync()
  if (!(await getRemoteSyncStatus()).connected) {
    return null
  }
  return {
    paired: true as const,
    initialSyncSucceeded: initialSyncResult.success,
    message:
      initialSyncResult.success ?
        'Device connected and initial sync completed.'
      : 'Device connected, but the initial sync failed. Open Cloud sync settings to retry.'
  }
}

// Cryptographic Constants
const FACENOX_MAGIC = Buffer.from('FACENOX\x00\x01')
const SALT_SIZE = 16
const IV_SIZE = 12
const TAG_SIZE = 16
const KEY_SIZE = 32 // AES-256
const PBKDF2_ITERS = 480_000
const PBKDF2_DIGEST = 'sha256'

// Key Derivation
function deriveKey(password: string, salt: Buffer): Buffer {
  return crypto.pbkdf2Sync(password, salt, PBKDF2_ITERS, KEY_SIZE, PBKDF2_DIGEST)
}

// Encrypt
function encryptBackup(plaintext: Buffer, password: string): Buffer {
  const salt = crypto.randomBytes(SALT_SIZE)
  const iv = crypto.randomBytes(IV_SIZE)
  const key = deriveKey(password, salt)

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const tag = cipher.getAuthTag() // 16 bytes

  // Standard AES-GCM blob layout matching Python: MAGIC | SALT | IV | CIPHERTEXT | TAG
  return Buffer.concat([FACENOX_MAGIC, salt, iv, ciphertext, tag])
}

// Decrypt
function decryptBackup(blob: Buffer, password: string): Buffer {
  const magicLen = FACENOX_MAGIC.length
  const minLen = magicLen + SALT_SIZE + IV_SIZE + TAG_SIZE + 1

  if (blob.length < minLen) {
    throw new Error('Invalid or incomplete .facenox backup file.')
  }

  const magic = blob.subarray(0, magicLen)
  if (!crypto.timingSafeEqual(magic, FACENOX_MAGIC)) {
    throw new Error('Invalid backup file. Select a valid .facenox backup.')
  }

  const salt = blob.subarray(magicLen, magicLen + SALT_SIZE)
  const iv = blob.subarray(magicLen + SALT_SIZE, magicLen + SALT_SIZE + IV_SIZE)
  const payload = blob.subarray(magicLen + SALT_SIZE + IV_SIZE)
  const key = deriveKey(password, salt)

  // 1. Try standard layout: [CIPHERTEXT][TAG] (Python AESGCM output format)
  try {
    const ciphertext = payload.subarray(0, payload.length - TAG_SIZE)
    const tag = payload.subarray(payload.length - TAG_SIZE)
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    // 2. Fallback to legacy format: [TAG][CIPHERTEXT]
    try {
      const tag = payload.subarray(0, TAG_SIZE)
      const ciphertext = payload.subarray(TAG_SIZE)
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      throw new Error('Decryption failed. The password is incorrect or the file is corrupted.')
    }
  }
}

async function getExtendedSyncStatus() {
  const status = await getRemoteSyncStatus()
  let unsyncedRecordsCount: number | undefined
  let unsyncedSessionsCount: number | undefined
  try {
    const statsUrl =
      status.lastSyncedAt ?
        `${backendService.getUrl()}/attendance/stats?last_synced_at=${encodeURIComponent(status.lastSyncedAt)}`
      : `${backendService.getUrl()}/attendance/stats`
    const response = await fetch(statsUrl, {
      method: 'GET',
      headers: authHeaders(),
      signal: AbortSignal.timeout(5000)
    })
    if (response.ok) {
      const stats = (await response.json()) as {
        unsynced_records_count?: unknown
        unsynced_sessions_count?: unknown
      }
      const records = stats.unsynced_records_count
      const sessions = stats.unsynced_sessions_count
      if (typeof records === 'number' && Number.isSafeInteger(records) && records >= 0) {
        unsyncedRecordsCount = records
      }
      if (typeof sessions === 'number' && Number.isSafeInteger(sessions) && sessions >= 0) {
        unsyncedSessionsCount = sessions
      }
    }
  } catch (err) {
    console.warn('[Sync] Failed to fetch unsynced counts:', err)
  }
  return {
    ...status,
    unsyncedRecordsCount,
    unsyncedSessionsCount
  }
}

// IPC Registration
export function registerSyncHandlers() {
  ipcMain.handle('sync:restart-manager', async () => {
    const status = await getRemoteSyncStatus()
    if (status.enabled && status.connected) {
      await syncManager.start()
    } else {
      syncManager.stop()
    }
    return {
      success: true,
      config: await getExtendedSyncStatus()
    }
  })

  ipcMain.handle('sync:trigger-now', async () => {
    return await syncManager.performSync()
  })

  ipcMain.handle('sync:trigger-debounced', async () => {
    await syncManager.triggerDebouncedSync()
  })

  ipcMain.handle('sync:get-config', async (_event, options?: { includeCounts?: boolean }) => {
    return options?.includeCounts === false ? await getRemoteSyncStatus() : await getExtendedSyncStatus()
  })

  ipcMain.handle('sync:update-config', async (_event, updates: Record<string, unknown> = {}) => {
    if (typeof updates.remoteBaseUrl === 'string') {
      const currentUrl = resolveRemoteBaseUrl((persistentStore.get('sync.remoteBaseUrl') as string) || '')
      const requestedUrl = resolveRemoteBaseUrl(updates.remoteBaseUrl)
      if (persistentStore.get('sync.deviceId') && requestedUrl !== currentUrl) {
        throw new Error('Disconnect before changing the Cloud server.')
      }
      const trimmed = updates.remoteBaseUrl.trim()
      if (!trimmed || isOfficialCloudUrl(trimmed) || trimmed === DEFAULT_REMOTE_BASE_URL) {
        persistentStore.set('sync.remoteBaseUrl', '')
      } else {
        persistentStore.set('sync.remoteBaseUrl', normalizeRemoteBaseUrl(trimmed))
      }
      if (resolveRemoteBaseUrl((persistentStore.get('sync.remoteBaseUrl') as string) || '') !== currentUrl) {
        await discardPendingPairingMismatch()
        reversePairingSession.invalidate()
      }
    }

    if (typeof updates.deviceName === 'string') {
      persistentStore.set('sync.deviceName', updates.deviceName.trim())
    }

    if (typeof updates.intervalMinutes === 'number' && Number.isFinite(updates.intervalMinutes)) {
      persistentStore.set('sync.intervalMinutes', Math.max(1, Math.round(updates.intervalMinutes)))
    }

    if (typeof updates.enabled === 'boolean') {
      persistentStore.set('sync.enabled', updates.enabled)
    }

    const status = await getRemoteSyncStatus()
    if (status.enabled && status.connected) {
      await syncManager.start()
    } else {
      syncManager.stop()
    }

    state.mainWindow?.webContents.send('sync:data-changed')

    return await getExtendedSyncStatus()
  })

  ipcMain.handle(
    'sync:pair-device',
    async (
      _event,
      input: {
        remoteBaseUrl?: string
        pairingCode?: string
        deviceName?: string
      } = {}
    ) => {
      const remoteBaseUrl = resolveRemoteBaseUrl(input.remoteBaseUrl || '')
      const pairingCode = (input.pairingCode || '').trim().toUpperCase()
      const deviceName = (input.deviceName || '').trim() || 'Facenox Desktop'

      if (!pairingCode) {
        return {
          success: false,
          error: 'Pairing code is required.'
        }
      }

      if (pairingCode.length < 6) {
        return {
          success: false,
          error: 'Pairing code must be at least 6 characters.'
        }
      }

      try {
        await requireSecretStorage()
        await discardPendingPairingMismatch()
        const recoveryKey = await getDirectPairingRecoveryKey(remoteBaseUrl, pairingCode)
        const response = await fetch(`${remoteBaseUrl}/api/device/pair`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Facenox-Version': getCurrentVersion(),
            'User-Agent': 'Facenox-Desktop-Pair'
          },
          body: JSON.stringify({
            pairing_code: pairingCode,
            recovery_key: recoveryKey,
            device_name: deviceName,
            app_version: getCurrentVersion()
          }),
          signal: AbortSignal.timeout(30000)
        })

        const responseText = await response.text()
        let payload: Record<string, unknown> | null = null
        if (responseText) {
          try {
            payload = JSON.parse(responseText) as Record<string, unknown>
          } catch {
            payload = null
          }
        }

        if (!response.ok) {
          return {
            success: false,
            error:
              typeof payload?.error === 'string' ? payload.error : `Connection failed with HTTP ${response.status}.`
          }
        }

        if (!payload) throw new Error('Invalid pairing response.')
        await finalizeDevicePairing(remoteBaseUrl, deviceName, payload)
        reversePairingSession.invalidate({ clearCooldown: true, remoteBaseUrl })

        persistentStore.delete(DIRECT_PAIRING_ATTEMPT)
        await syncManager.start({ skipCatchUp: true })
        const initialSyncResult = await syncManager.performSync()

        state.mainWindow?.webContents.send('sync:data-changed')

        return {
          success: true,
          config: await getExtendedSyncStatus(),
          initialSyncSucceeded: initialSyncResult.success,
          message:
            initialSyncResult.success ?
              'Device connected and initial sync completed.'
            : 'Device connected, but the initial sync failed. Open Cloud sync settings to retry.'
        }
      } catch (error) {
        state.mainWindow?.webContents.send('sync:data-changed')
        return {
          success: false,
          error: error instanceof Error ? error.message : 'Connection failed.'
        }
      }
    }
  )

  ipcMain.handle(
    'sync:initiate-reverse-pairing',
    async (
      _event,
      input: {
        remoteBaseUrl?: string
        deviceName?: string
        forceNew?: boolean
      } = {}
    ) => {
      const remoteBaseUrl = resolveRemoteBaseUrl(input.remoteBaseUrl || '')
      const deviceName = (input.deviceName || '').trim() || 'Facenox Desktop'

      if ((await getRemoteSyncStatus()).connected) {
        await discardPendingPairingMismatch()
        reversePairingSession.invalidate()
        return { success: false, error: 'This device is already connected to Cloud.' }
      }

      if (input.forceNew) {
        await discardPendingPairingMismatch()
      }

      return await reversePairingSession.getOrInitiate(
        {
          remoteBaseUrl,
          deviceName,
          forceNew: Boolean(input.forceNew)
        },
        async () => {
          try {
            if ((await getRemoteSyncStatus()).connected) {
              return { success: false, error: 'This device is already connected to Cloud.' }
            }
            await requireSecretStorage()
            const response = await fetch(`${remoteBaseUrl}/api/device/code`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Facenox-Version': getCurrentVersion(),
                'User-Agent': 'Facenox-Desktop-ReversePair'
              },
              body: JSON.stringify({
                device_name: deviceName,
                app_version: getCurrentVersion(),
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone
              }),
              signal: AbortSignal.timeout(15000)
            })

            if (!response.ok) {
              let errorDetail = `HTTP ${response.status}`
              let errJson: { message?: string; error?: string; retryAfter?: unknown } | null = null
              const contentType = response.headers.get('content-type') || ''
              if (contentType.includes('application/json')) {
                try {
                  errJson = (await response.json()) as { message?: string; error?: string; retryAfter?: unknown }
                  errorDetail = errJson.message || errJson.error || errorDetail
                } catch {
                  // ignore
                }
              } else {
                const text = await response.text().catch(() => '')
                if (text && text.length < 120 && !text.includes('<') && !text.includes('{')) {
                  errorDetail = `${errorDetail}: ${text.trim()}`
                } else if (response.status === 404) {
                  errorDetail = `Endpoint not found (HTTP 404 at ${remoteBaseUrl})`
                } else {
                  errorDetail = `Server returned HTTP ${response.status} (${response.statusText || 'Error'})`
                }
              }

              const retryAfterSeconds =
                response.status === 429 ? (parseRetryAfterSeconds(response.headers, errJson) ?? 60) : undefined

              return {
                success: false,
                error: response.status === 429 ? errorDetail : `Failed to initiate pairing: ${errorDetail}`,
                retryAfterSeconds
              }
            }

            const data = (await response.json()) as {
              device_code: string
              user_code: string
              verification_uri: string
              verification_uri_complete: string
              expires_in: number
              interval?: number
            }

            return {
              success: true,
              data: {
                deviceCode: data.device_code,
                userCode: data.user_code,
                verificationUri: data.verification_uri,
                verificationUriComplete: data.verification_uri_complete,
                expiresIn: data.expires_in,
                interval: data.interval || 3
              }
            }
          } catch (error) {
            return {
              success: false,
              error: error instanceof Error ? error.message : 'Could not connect to Facenox Cloud.'
            }
          }
        }
      )
    }
  )

  interface DeviceTokenPollPayload {
    status?: 'pending' | 'approved' | 'expired' | 'denied' | 'error' | 'network_error'
    error?: string
    message?: string
    retryAfter?: unknown
    deviceId?: string
    deviceToken?: string
    encryptionKey?: string
    organizationId?: string
    organizationName?: string
    siteId?: string
    siteName?: string
  }

  ipcMain.handle(
    'sync:poll-device-authorization',
    async (
      _event,
      input: {
        remoteBaseUrl?: string
        deviceCode: string
        deviceName?: string
      }
    ) => {
      const remoteBaseUrl = resolveRemoteBaseUrl(input.remoteBaseUrl || '')
      const deviceCode = (input.deviceCode || '').trim()
      const deviceName = (input.deviceName || '').trim() || 'Facenox Desktop'

      if (!deviceCode) {
        return { status: 'error', error: 'deviceCode is required.' }
      }

      try {
        const response = await fetch(`${remoteBaseUrl}/api/device/token`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Facenox-Version': getCurrentVersion(),
            'User-Agent': 'Facenox-Desktop-ReversePair'
          },
          body: JSON.stringify({ device_code: deviceCode }),
          signal: AbortSignal.timeout(15000)
        })

        const payload = (await response.json().catch(() => null)) as DeviceTokenPollPayload | null

        if (!response.ok) {
          if (payload?.error === 'authorization_pending') {
            return { status: 'pending' }
          }
          if (payload?.error === 'slow_down' || response.status === 429) {
            return {
              status: 'pending',
              slowDown: true,
              retryAfterSeconds: parseRetryAfterSeconds(response.headers, payload)
            }
          }
          if (payload?.error === 'expired_token') {
            reversePairingSession.invalidate({ deviceCode })
            return { status: 'expired', error: 'Pairing code expired.' }
          }
          if (payload?.error === 'access_denied') {
            reversePairingSession.invalidate({ deviceCode })
            return { status: 'denied', error: 'Device pairing was denied by the administrator.' }
          }
          reversePairingSession.invalidate({ deviceCode })
          return {
            status: 'error',
            error: payload?.message || payload?.error || `HTTP ${response.status}`
          }
        }

        if (payload?.status === 'pending') {
          return { status: 'pending' }
        }

        if (payload?.status === 'approved' && payload.deviceToken) {
          reversePairingSession.invalidate({ deviceCode, clearCooldown: true, remoteBaseUrl })
          try {
            await finalizeDevicePairing(remoteBaseUrl, deviceName, payload as Record<string, unknown>)
          } catch (finalizeError) {
            state.mainWindow?.webContents.send('sync:data-changed')
            return {
              status: 'error',
              error: finalizeError instanceof Error ? finalizeError.message : 'Could not finalize device pairing.'
            }
          }

          await syncManager.start({ skipCatchUp: true })
          const initialSyncResult = await syncManager.performSync()
          const config = await getExtendedSyncStatus()
          state.mainWindow?.webContents.send('sync:data-changed')

          return {
            status: 'approved',
            success: true,
            config,
            initialSyncSucceeded: initialSyncResult.success,
            message:
              initialSyncResult.success ?
                'Device connected and initial sync completed.'
              : 'Device connected, but the initial sync failed. Open Cloud sync settings to retry.'
          }
        }

        return { status: payload?.status || 'pending' }
      } catch (error) {
        return {
          status: 'network_error',
          error: error instanceof Error ? error.message : 'Polling connection error.'
        }
      }
    }
  )

  ipcMain.handle('sync:disconnect-device', async (_event, options?: { clearLocalData?: boolean }) => {
    await discardPendingPairingMismatch()
    const clearLocalData = Boolean(options?.clearLocalData)
    const status = await getRemoteSyncStatus()
    let warning: string | null =
      !status.connected && status.organizationId && status.siteId && status.deviceId ?
        'The saved Cloud credential could not be used, so this device may still be paired in Cloud. Check Cloud > Devices and remove it there if needed before pairing again.'
      : null
    await syncManager.suspend()
    let localResetAttempted = false
    let localResetCompleted = false
    try {
      if (clearLocalData) {
        localResetAttempted = true
        const wipeRes = await fetch(`${backendService.getUrl()}/attendance/wipe?hard=true`, {
          method: 'POST',
          headers: authHeaders(),
          signal: AbortSignal.timeout(30000)
        })
        if (!wipeRes.ok) {
          throw new Error(`Could not clear the local directory (HTTP ${wipeRes.status}).`)
        }
        localResetCompleted = true
      }
      const local = await fetch(`${backendService.getUrl()}/attendance/unpair`, {
        method: 'POST',
        headers: authHeaders(),
        signal: AbortSignal.timeout(10000)
      })
      if (!local.ok)
        throw new Error(
          `Could not disconnect the local database (HTTP ${local.status}). Your connection has been retained.`
        )
    } catch (error) {
      if (localResetAttempted) {
        const operationError = error instanceof Error ? error.message : 'Could not complete the local reset.'
        const resetOutcome =
          localResetCompleted ?
            'Local data has already been cleared.'
          : 'The local reset did not complete cleanly; some local data may already have been removed.'
        const message = `${operationError} ${resetOutcome} Cloud sync is paused to prevent data from being downloaded again. Retry Unpair to finish disconnecting.`
        persistentStore.set('sync.enabled', false)
        persistentStore.set('sync.lastSyncStatus', 'error')
        persistentStore.set('sync.lastSyncMessage', message)
        state.mainWindow?.webContents.send('sync:data-changed')
        throw new Error(message, { cause: error })
      }
      await syncManager.start({ skipCatchUp: true })
      throw error
    }
    if (status.connected && !clearLocalData) {
      persistentStore.set('sync.dataOrigin', {
        organizationId: status.organizationId,
        siteId: status.siteId,
        remoteBaseUrl: status.remoteBaseUrl
      })
    }
    if (status.connected) {
      try {
        const response = await fetch(`${status.remoteBaseUrl}/api/device/unpair`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${await getSecret('sync.deviceToken')}`,
            'X-Facenox-Version': getCurrentVersion(),
            'User-Agent': 'Facenox-Desktop-Unpair'
          },
          body: JSON.stringify({
            device_id: status.deviceId
          }),
          signal: AbortSignal.timeout(30000)
        })

        if (response.status === 401) {
          warning =
            'Cloud rejected the saved device credential. Check Cloud > Devices and remove this device there if it is still paired.'
        } else if (!response.ok && response.status !== 404) {
          const text = await response.text()
          warning = text || `Remote disconnect returned HTTP ${response.status}.`
        }
      } catch (error) {
        warning = error instanceof Error ? error.message : 'Remote disconnect failed.'
      }
    }

    clearRemoteConnection()
    reversePairingSession.invalidate({ clearCooldown: true, remoteBaseUrl: status.remoteBaseUrl })
    if (clearLocalData) {
      clearLocalSyncMetadata()
    }
    persistentStore.set('sync.lastSyncStatus', 'idle')
    persistentStore.set(
      'sync.lastSyncMessage',
      warning ? `Disconnected locally. Remote warning: ${warning}`
      : clearLocalData ? 'Device unpaired and local directory cleared.'
      : 'Device disconnected from Facenox Cloud.'
    )
    syncManager.stop()

    if (clearLocalData) state.mainWindow?.webContents.send('sync:directory-changed')
    state.mainWindow?.webContents.send('sync:policy-changed')
    state.mainWindow?.webContents.send('sync:data-changed')

    return {
      success: true,
      warning,
      config: await getExtendedSyncStatus()
    }
  })

  ipcMain.handle('sync:get-local-directory-summary', async () => {
    try {
      const response = await fetch(`${backendService.getUrl()}/attendance/export`, {
        method: 'POST',
        headers: authHeaders(),
        signal: AbortSignal.timeout(15000)
      })
      if (!response.ok) {
        return {
          success: false,
          error: await readBackendErrorMessage(response, `Could not inspect local directory (HTTP ${response.status}).`)
        }
      }
      const data = (await response.json()) as Record<string, unknown>
      const countOf = (key: string) => (Array.isArray(data[key]) ? data[key].length : 0)
      return {
        success: true,
        counts: {
          groups: countOf('groups'),
          members: countOf('members'),
          records: countOf('records'),
          sessions: countOf('sessions')
        }
      }
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Could not inspect local directory.'
      }
    }
  })

  async function finishLocalDirectoryResolution(remoteBaseUrl: string, contextLabel: string) {
    clearLocalSyncMetadata()
    reversePairingSession.invalidate({ remoteBaseUrl })
    persistentStore.set('sync.lastSyncStatus', 'idle')
    persistentStore.set('sync.lastSyncMessage', null)
    syncManager.stop()

    const pendingCompletion = await completePendingMismatchPairing(remoteBaseUrl).catch((err) => {
      console.warn(`[Sync] Failed to finalize pending mismatch after ${contextLabel}:`, err)
      return null
    })

    state.mainWindow?.webContents.send('sync:directory-changed')
    state.mainWindow?.webContents.send('sync:policy-changed')
    state.mainWindow?.webContents.send('sync:data-changed')

    return {
      success: true,
      paired: Boolean(pendingCompletion?.paired),
      initialSyncSucceeded: pendingCompletion?.initialSyncSucceeded,
      message: pendingCompletion?.message,
      config: await getExtendedSyncStatus()
    }
  }

  ipcMain.handle('sync:migrate-local-directory', async () => {
    const status = await getRemoteSyncStatus()
    if (status.connected) {
      throw new Error('Disconnect the current device before migrating the local directory.')
    }
    await syncManager.suspend()
    if (status.organizationId || status.deviceId) {
      const unpairRes = await fetch(`${backendService.getUrl()}/attendance/unpair`, {
        method: 'POST',
        headers: authHeaders(),
        signal: AbortSignal.timeout(10000)
      }).catch((error) => {
        throw new Error(
          `Could not reach the local attendance service to prepare the directory for migration: ${error instanceof Error ? error.message : String(error)}`
        )
      })
      if (!unpairRes.ok) {
        throw new Error(
          await readBackendErrorMessage(
            unpairRes,
            `Could not prepare local directory for migration (HTTP ${unpairRes.status}).`
          )
        )
      }
      clearRemoteConnection()
    }

    return await finishLocalDirectoryResolution(status.remoteBaseUrl, 'migration')
  })

  ipcMain.handle('sync:reset-local-directory', async () => {
    const status = await getRemoteSyncStatus()
    if (status.connected) {
      throw new Error('Disconnect the current device before resetting the local directory.')
    }
    await syncManager.suspend()
    const wipeRes = await fetch(`${backendService.getUrl()}/attendance/wipe?hard=true`, {
      method: 'POST',
      headers: authHeaders(),
      signal: AbortSignal.timeout(30000)
    })
    if (!wipeRes.ok) {
      throw new Error(await readBackendErrorMessage(wipeRes, `Could not clear local data (HTTP ${wipeRes.status}).`))
    }

    if (status.organizationId || status.deviceId) {
      const unpairRes = await fetch(`${backendService.getUrl()}/attendance/unpair`, {
        method: 'POST',
        headers: authHeaders(),
        signal: AbortSignal.timeout(10000)
      }).catch((error) => {
        throw new Error(
          `Could not reach the local attendance service to finish clearing the directory: ${error instanceof Error ? error.message : String(error)}`
        )
      })
      if (!unpairRes.ok) {
        throw new Error(
          await readBackendErrorMessage(
            unpairRes,
            `Could not finish clearing local pairing (HTTP ${unpairRes.status}).`
          )
        )
      }
      clearRemoteConnection()
    }

    return await finishLocalDirectoryResolution(status.remoteBaseUrl, 'local reset')
  })

  ipcMain.handle('sync:cancel-pending-pairing', async () => {
    await discardPendingPairingMismatch()
    return { success: true }
  })

  ipcMain.handle('sync:pick-import-file', async () => {
    try {
      const { canceled, filePaths } = await dialog.showOpenDialog({
        title: 'Open Facenox backup',
        filters: [{ name: 'Facenox Backup', extensions: ['facenox'] }],
        properties: ['openFile'],
        buttonLabel: 'Open backup'
      })

      if (canceled || filePaths.length === 0) {
        return { canceled: true }
      }

      return { canceled: false, filePath: filePaths[0] }
    } catch (error) {
      console.error('[Backup] Picking file failed:', error)
      return {
        canceled: true,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  })

  ipcMain.handle('sync:export-data', async (_event, password?: string) => {
    try {
      if (!password) {
        throw new Error('Password is required to export a backup.')
      }

      const exportUrl = `${backendService.getUrl()}/backup/export`
      const exportRes = await fetch(exportUrl, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        signal: AbortSignal.timeout(60_000)
      })

      if (!exportRes.ok) {
        const errText = await exportRes.text()
        throw new Error(`Backup export failed: HTTP ${exportRes.status}: ${errText}`)
      }

      const backupPayload = await exportRes.json()

      const { canceled, filePath } = await dialog.showSaveDialog({
        title: 'Save Facenox backup',
        defaultPath: `facenox-backup-${new Date().toISOString().slice(0, 10)}.facenox`,
        filters: [{ name: 'Facenox Backup', extensions: ['facenox'] }],
        buttonLabel: 'Save backup'
      })

      if (canceled || !filePath) return { success: false, canceled: true }

      const plaintext = Buffer.from(JSON.stringify(backupPayload), 'utf-8')
      const encrypted = encryptBackup(plaintext, password)
      await fs.writeFile(filePath, encrypted)

      return { success: true, filePath }
    } catch (error) {
      console.error('[Backup] Export failed:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  })

  ipcMain.handle('sync:import-data', async (_event, password?: string, filePath?: string, overwrite = false) => {
    try {
      if (!password) {
        throw new Error('Password is required to restore a backup.')
      }

      if (!filePath) {
        throw new Error('File path is required to restore a backup.')
      }

      // 3. Read encrypted file and decrypt
      const encryptedBlob = await fs.readFile(filePath)
      let plaintext: Buffer
      try {
        plaintext = decryptBackup(encryptedBlob, password)
      } catch (decryptErr) {
        return {
          success: false,
          error: decryptErr instanceof Error ? decryptErr.message : 'Decryption failed.'
        }
      }

      // 4. Parse backup structure
      const backupPayload = JSON.parse(plaintext.toString('utf-8'))

      // 5. Send to Python backend for full restoration (attendance + biometrics)
      const importUrl = `${backendService.getUrl()}/backup/import`
      const importRes = await fetch(importUrl, {
        method: 'POST',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          version: backupPayload.version ?? 1,
          exported_at: backupPayload.exported_at,
          attendance: {
            data: backupPayload.attendance,
            overwrite_existing: overwrite
          },
          biometrics: backupPayload.biometrics ?? []
        }),
        signal: AbortSignal.timeout(120_000)
      })

      if (!importRes.ok) {
        const err = await importRes.text()
        throw new Error(`Import failed: ${err}`)
      }

      const result = (await importRes.json()) as { message?: string }
      state.mainWindow?.webContents.send('sync:directory-changed')
      state.mainWindow?.webContents.send('sync:policy-changed')
      await syncManager.triggerDebouncedSync(1000)
      return { success: true, message: result.message }
    } catch (error) {
      console.error('[Backup] Import failed:', error)
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error)
      }
    }
  })
}
