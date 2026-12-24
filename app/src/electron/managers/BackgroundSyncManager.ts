import Ably from 'ably'
import { type SyncPushPayload, type FaceEmbedding } from '../../shared/syncContract.js'
import { withLocalBackendHeaders } from '../localBackendScope.js'
import { clearSecret, getSecret, persistentStore, setSecret } from '../persistentStore.js'
import { backendService } from '../backendService.js'
import { state } from '../State.js'
import { getCurrentVersion, checkForUpdates, notifyRenderer } from '../updater.js'
import { decryptEmbedding, encryptEmbedding } from './EmbeddingCrypto.js'
import { buildSyncChunks } from './syncChunks.js'
import { parseAblyTokenRequest } from './ablyTokenRequest.js'
import {
  clearDeviceCredentials,
  clearLocalSyncMetadata,
  clearRemoteConnection,
  deleteStoreKey
} from './syncConnectionState.js'
import { DEFAULT_REMOTE_BASE_URL, DEFAULT_SYNC_INTERVAL_MINUTES } from '../../services/syncDefaults.js'
const STARTUP_CATCH_UP_DELAY_MS = 5000
const MIN_PUSH_INTERVAL_MS = 5500
const TRANSIENT_RETRY_DELAYS_MS = [15_000, 60_000, 5 * 60_000]
const ABLY_RECOVERY_DELAYS_MS = [30_000, 120_000, 600_000]
const NON_RETRYABLE_STATUSES = new Set([400, 401, 402, 403, 422, 426])

function authHeaders(extra: Record<string, string> = {}) {
  const token = backendService.getToken()
  return withLocalBackendHeaders(token ? { 'X-Facenox-Token': token, ...extra } : { ...extra })
}

function toRemoteIsoDateTime(value: unknown): string | null {
  if (value == null || value === '') {
    return null
  }

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString()
  }

  if (typeof value !== 'string') {
    return null
  }

  const trimmed = value.trim()
  if (!trimmed) {
    return null
  }

  const direct = new Date(trimmed)
  if (!Number.isNaN(direct.getTime())) {
    return direct.toISOString()
  }

  const assumedUtc = new Date(`${trimmed}Z`)
  if (!Number.isNaN(assumedUtc.getTime())) {
    return assumedUtc.toISOString()
  }

  return null
}

function normalizeAttendanceExportForRemote(
  attendanceExport: Record<string, unknown>
): SyncPushPayload['attendance_export'] {
  const groups = Array.isArray(attendanceExport.groups) ? attendanceExport.groups : []
  const members = Array.isArray(attendanceExport.members) ? attendanceExport.members : []
  const records = Array.isArray(attendanceExport.records) ? attendanceExport.records : []
  const sessions = Array.isArray(attendanceExport.sessions) ? attendanceExport.sessions : []

  const sanitizedAttendance: Record<string, unknown> = { ...attendanceExport }
  delete sanitizedAttendance.biometrics

  return {
    ...sanitizedAttendance,
    exported_at: toRemoteIsoDateTime(attendanceExport.exported_at) ?? new Date().toISOString(),
    groups: groups.map((group) => {
      const candidate = typeof group === 'object' && group !== null ? group : {}
      return {
        ...candidate,
        created_at: toRemoteIsoDateTime((candidate as { created_at?: unknown }).created_at) ?? new Date().toISOString(),
        settings:
          (
            typeof (candidate as { settings?: unknown }).settings === 'object' &&
            (candidate as { settings?: unknown }).settings !== null
          ) ?
            (candidate as { settings: Record<string, unknown> }).settings
          : {
              late_threshold_minutes: 15,
              late_threshold_enabled: false,
              class_start_time: null,
              track_checkout: false
            }
      }
    }),
    members: members.map((member) => {
      const candidate = typeof member === 'object' && member !== null ? member : {}
      const personId = String((candidate as { person_id?: unknown }).person_id || '')
      const id = String((candidate as { id?: unknown }).id || personId)
      return {
        ...candidate,
        id,
        person_id: personId,
        group_id: String((candidate as { group_id?: unknown }).group_id || 'default'),
        joined_at: toRemoteIsoDateTime((candidate as { joined_at?: unknown }).joined_at) ?? new Date().toISOString()
      }
    }),
    records: records.map((record) => {
      const candidate = typeof record === 'object' && record !== null ? record : {}
      const personId = String((candidate as { person_id?: unknown }).person_id || '')
      const memberId = String((candidate as { member_id?: unknown }).member_id || personId)
      return {
        ...candidate,
        person_id: personId,
        member_id: memberId,
        timestamp: toRemoteIsoDateTime((candidate as { timestamp?: unknown }).timestamp) ?? new Date().toISOString()
      }
    }),
    sessions: sessions.map((session) => {
      const candidate = typeof session === 'object' && session !== null ? session : {}
      const personId = String((candidate as { person_id?: unknown }).person_id || '')
      const memberId = String((candidate as { member_id?: unknown }).member_id || personId)
      return {
        ...candidate,
        person_id: personId,
        member_id: memberId,
        check_in_time: toRemoteIsoDateTime((candidate as { check_in_time?: unknown }).check_in_time),
        check_out_time: toRemoteIsoDateTime((candidate as { check_out_time?: unknown }).check_out_time)
      }
    }),
    settings:
      typeof attendanceExport.settings === 'object' && attendanceExport.settings !== null ?
        attendanceExport.settings
      : {
          late_threshold_minutes: 15,
          enable_location_tracking: false,
          confidence_threshold: 0.8,
          attendance_cooldown_seconds: 10,
          relog_cooldown_seconds: 1800,
          enable_liveness_detection: false,
          max_recognition_faces_per_frame: 6,
          data_retention_days: 0
        }
  } as SyncPushPayload['attendance_export']
}

interface DeviceCommand {
  id: string
  command: string
  payload: Record<string, unknown>
}

interface CommandResult {
  success?: boolean
  message?: string
  error?: string
  [key: string]: unknown
}

async function readCommandError(response: Response, fallback: string): Promise<string> {
  const text = await response.text().catch(() => '')
  if (!text) return `${fallback} (HTTP ${response.status}).`

  try {
    const body = JSON.parse(text) as { detail?: unknown; error?: unknown; message?: unknown }
    const detail = [body.detail, body.error, body.message].find(
      (value): value is string => typeof value === 'string' && value.trim().length > 0
    )
    if (detail) return detail.trim()
  } catch {
    // The backend did not return JSON. Keep a short, inert excerpt below.
  }

  const compact = text.replace(/\s+/g, ' ').trim()
  return compact ?
      `${fallback} (HTTP ${response.status}): ${compact.slice(0, 500)}`
    : `${fallback} (HTTP ${response.status}).`
}

interface SyncAcknowledgements {
  groups: Record<string, number>
  members: Record<string, number>
  faces: Record<string, number>
  accepted: {
    groups: Record<string, number>
    members: Record<string, number>
    faces: Record<string, number>
  }
}
function emptyAcknowledgements(): SyncAcknowledgements {
  return { groups: {}, members: {}, faces: {}, accepted: { groups: {}, members: {}, faces: {} } }
}

export class BackgroundSyncManager {
  private timer: NodeJS.Timeout | null = null
  private commandTimer: NodeJS.Timeout | null = null
  private catchUpTimer: NodeJS.Timeout | null = null
  private debounceTimer: NodeJS.Timeout | null = null
  private retryTimer: NodeJS.Timeout | null = null
  private consecutiveTransientFailures = 0
  private lastPushCompletedAt = 0
  private ablyClient: Ably.Realtime | null = null
  private ablyChannel: Ably.RealtimeChannel | null = null
  private ablyWasDisconnected = false
  private ablyRetryTimer: NodeJS.Timeout | null = null
  private ablyRetryAttempt = 0
  private isSyncing = false
  private isPollingCommands = false
  private isWiping = false
  /** When true, a sync will be re-triggered once the current one finishes. */
  private pendingSyncRequested = false
  private pendingPullRequested = false
  private suspended = false
  private abortController: AbortController | null = null
  private idlePromise: Promise<void> = Promise.resolve()
  private finishSync: (() => void) | null = null
  private lifecycleGeneration = 0
  private realtimeGeneration = 0

  private requestSignal(timeout: number) {
    return this.abortController ?
        AbortSignal.any([this.abortController.signal, AbortSignal.timeout(timeout)])
      : AbortSignal.timeout(timeout)
  }

  async suspend() {
    this.suspended = true
    this.stop()
    this.abortController?.abort()
    await this.idlePromise
    const deadline = Date.now() + 10000
    while ((this.isPollingCommands || this.isWiping) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }

  private async getSyncConfig() {
    let deviceToken: string
    let encryptionKey = ''
    try {
      deviceToken = (await getSecret('sync.deviceToken')) || ''
      encryptionKey = (await getSecret('sync.encryptionKey')) || ''
    } catch (error) {
      // Keyring failure pauses Cloud, not offline attendance or application startup.
      this.setLastSyncState({
        lastSyncStatus: 'error',
        lastSyncMessage: error instanceof Error ? error.message : 'Cloud credentials are unavailable.'
      })
      deviceToken = ''
    }
    return {
      enabled: persistentStore.get('sync.enabled') as boolean,
      remoteBaseUrl: (persistentStore.get('sync.remoteBaseUrl') as string) || DEFAULT_REMOTE_BASE_URL,
      siteId: (persistentStore.get('sync.siteId') as string) || '',
      deviceId: (persistentStore.get('sync.deviceId') as string) || '',
      deviceToken,
      encryptionKey,
      intervalMinutes: (persistentStore.get('sync.intervalMinutes') as number) || DEFAULT_SYNC_INTERVAL_MINUTES,
      lastSyncedAt: (persistentStore.get('sync.lastSyncedAt') as string | null) || null
    }
  }

  private clearCatchUpTimer() {
    if (this.catchUpTimer) {
      clearTimeout(this.catchUpTimer)
      this.catchUpTimer = null
    }
  }

  private clearRetryTimer() {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
  }

  private scheduleTransientRetry() {
    if (this.suspended || !this.timer) return
    const delayMs = TRANSIENT_RETRY_DELAYS_MS[this.consecutiveTransientFailures]
    if (delayMs === undefined) return
    this.consecutiveTransientFailures++
    this.clearRetryTimer()
    console.log(
      `[Sync] Transient failure; scheduling automatic retry #${this.consecutiveTransientFailures} in ${Math.round(delayMs / 1000)}s.`
    )
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      void this.performSync()
    }, delayMs)
  }

  async handleSystemResume() {
    const { enabled, remoteBaseUrl, siteId, deviceId, deviceToken } = await this.getSyncConfig()
    if (this.suspended || !enabled || !remoteBaseUrl || !siteId || !deviceId || !deviceToken) {
      return
    }
    this.consecutiveTransientFailures = 0
    this.clearRetryTimer()
    if (!this.timer) {
      await this.start({ skipCatchUp: true })
    } else if (
      !this.ablyClient ||
      this.ablyClient.connection?.state === 'failed' ||
      this.ablyClient.connection?.state === 'closed'
    ) {
      this.ablyRetryAttempt = 0
      void this.initRealtimeListener()
    }
    void this.triggerDebouncedSync(3000)
    void this.pollCommands()
  }

  private shouldRunCatchUpSync(intervalMinutes: number, lastSyncedAt: string | null) {
    if (persistentStore.get('sync.lastSyncStatus') === 'error' || Boolean(persistentStore.get('sync.pendingUpload'))) {
      return true
    }

    if (!lastSyncedAt) {
      return true
    }

    const lastSyncTime = new Date(lastSyncedAt).getTime()
    if (!Number.isFinite(lastSyncTime)) {
      return true
    }

    return Date.now() - lastSyncTime >= Math.max(1, intervalMinutes) * 60 * 1000
  }

  private scheduleCatchUpSync(delayMs = STARTUP_CATCH_UP_DELAY_MS) {
    this.clearCatchUpTimer()
    this.catchUpTimer = setTimeout(() => {
      this.catchUpTimer = null
      void this.performSync()
    }, delayMs)
  }

  private setLastSyncState(syncState: {
    lastSyncedAt?: string | null
    lastSyncStatus: 'idle' | 'success' | 'error'
    lastSyncMessage: string | null
  }) {
    if (syncState.lastSyncedAt !== undefined) {
      persistentStore.set('sync.lastSyncedAt', syncState.lastSyncedAt)
    }
    persistentStore.set('sync.lastSyncStatus', syncState.lastSyncStatus)
    persistentStore.set('sync.lastSyncMessage', syncState.lastSyncMessage)

    // Broadcast the status change to the renderer
    state.mainWindow?.webContents.send('sync:data-changed')
  }

  private async persistLivenessRequirement(forced: boolean) {
    const response = await fetch(`${backendService.getUrl()}/attendance/settings/cloud-liveness`, {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ force_liveness_detection: forced }),
      signal: this.requestSignal(15000)
    })
    if (!response.ok) throw new Error('Could not apply the Cloud liveness requirement.')
  }

  async restoreCachedPolicy() {
    const paired = Boolean(persistentStore.get('sync.organizationId') && persistentStore.get('sync.deviceId'))
    await this.persistLivenessRequirement(paired && persistentStore.get('sync.policy.forceLiveness') === true)
  }

  private async applyRemotePolicy(policy?: Record<string, unknown> | null) {
    if (!policy || typeof policy !== 'object') return

    const settingsPayload: Record<string, unknown> = {}
    if (typeof policy.timezone === 'string') {
      // Apply the administrator-confirmed site clock to attendance, never to
      // the OS clock. Persist in the backend for offline scans and restarts.
      settingsPayload.attendance_timezone = policy.timezone
    }
    if (typeof policy.attendanceCooldownSeconds === 'number') {
      settingsPayload.attendance_cooldown_seconds = policy.attendanceCooldownSeconds
    }
    if (Object.keys(settingsPayload).length > 0) {
      const response = await fetch(`${backendService.getUrl()}/attendance/settings`, {
        method: 'PUT',
        headers: authHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(settingsPayload),
        signal: this.requestSignal(15000)
      })
      if (!response.ok) {
        throw new Error(
          typeof policy.timezone === 'string' ?
            'Could not apply the location attendance timezone.'
          : 'Could not apply the location attendance policy.'
        )
      }
    }
    if (typeof policy.forceLiveness === 'boolean') {
      await this.persistLivenessRequirement(policy.forceLiveness)
      persistentStore.set('sync.policy.forceLiveness', policy.forceLiveness)
    }

    const syncPolicyFieldMap: Array<[string, 'boolean' | 'number' | 'string']> = [
      ['trackCheckout', 'boolean'],
      ['lateThresholdEnabled', 'boolean'],
      ['lateThresholdMinutes', 'number'],
      ['attendanceCooldownSeconds', 'number'],
      ['minCheckoutDelayMinutes', 'number'],
      ['dataRetentionDays', 'number'],
      ['peopleLimit', 'number'],
      ['allowKioskDirectoryManagement', 'boolean'],
      ['allowAutoExport', 'boolean'],
      ['auditLogExportLimit', 'number'],
      ['organizationSlug', 'string']
    ]
    for (const [field, expectedType] of syncPolicyFieldMap) {
      const value = policy[field]
      if (typeof value === expectedType) {
        persistentStore.set(`sync.policy.${field}`, value)
      } else if (value === null) {
        deleteStoreKey(`sync.policy.${field}`)
      }
    }
    if (typeof policy.faceTemplateSync === 'boolean') {
      persistentStore.set('sync.policy.faceTemplateSync', policy.faceTemplateSync)
      if (!policy.faceTemplateSync) {
        void Promise.resolve(clearSecret('sync.encryptionKey')).catch((err) => {
          console.warn('[Sync] Failed to clear encryption key:', err)
        })
      }
    }

    // Keep sync-status consumers and local policy consumers on separate refresh channels.
    state.mainWindow?.webContents.send('sync:policy-changed')
    state.mainWindow?.webContents.send('sync:data-changed')
  }

  private createPolicyApplier() {
    const appliedPolicies = new Set<string>()
    return async (policy?: Record<string, unknown> | null) => {
      if (!policy || typeof policy !== 'object') return
      const signature = JSON.stringify(Object.entries(policy).sort(([a], [b]) => a.localeCompare(b)))
      if (appliedPolicies.has(signature)) return
      await this.applyRemotePolicy(policy)
      appliedPolicies.add(signature)
    }
  }

  private async initRealtimeListener() {
    this.teardownRealtimeListener()
    const generation = this.realtimeGeneration

    const { enabled, remoteBaseUrl, siteId, deviceToken } = await this.getSyncConfig()
    if (
      generation !== this.realtimeGeneration ||
      this.suspended ||
      !enabled ||
      !remoteBaseUrl ||
      !siteId ||
      !deviceToken
    ) {
      return
    }

    try {
      const cleanBaseUrl = remoteBaseUrl.replace(/\/+$/, '')
      console.log('[Ably] Initializing realtime sync connection...')

      this.ablyClient = new Ably.Realtime({
        authCallback: async (_data, callback) => {
          try {
            const res = await fetch(`${cleanBaseUrl}/api/sync/ably-token`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${deviceToken}`,
                'User-Agent': 'Facenox-Desktop-Ably'
              },
              signal: AbortSignal.timeout(15000)
            })

            if (!res.ok) {
              if (res.status === 401) {
                console.warn('[Ably] Device token unauthorized (HTTP 401); pausing realtime listener.')
                this.teardownRealtimeListener()
                callback('Unauthorized device token (HTTP 401)', null)
                return
              }
              throw new Error(`Ably token request failed: HTTP ${res.status}`)
            }

            const tokenRequest = parseAblyTokenRequest(await res.json())
            callback(null, tokenRequest)
          } catch (err) {
            const errorMsg = err instanceof Error ? err.message : String(err)
            console.warn('[Ably] Failed to fetch token request from cloud:', errorMsg)
            callback(errorMsg, null)
          }
        },
        autoConnect: true
      })

      this.ablyClient.connection.on('connected', () => {
        const recovered = this.ablyWasDisconnected || this.consecutiveTransientFailures > 0
        this.ablyWasDisconnected = false
        this.ablyRetryAttempt = 0
        this.clearAblyRetryTimer()
        console.log('[Ably] Connected.')
        const pending = persistentStore.get('sync.pendingUpload') as { rejected?: boolean } | null
        const lastStatus = persistentStore.get('sync.lastSyncStatus')
        const hasRecoverableWork = !pending?.rejected && (lastStatus === 'error' || Boolean(pending))
        if (recovered && hasRecoverableWork && !this.suspended && this.timer) {
          console.log('[Sync] Realtime reconnected after outage; scheduling catch-up sync.')
          this.consecutiveTransientFailures = 0
          this.clearRetryTimer()
          void this.triggerDebouncedSync(1500)
          void this.pollCommands()
        }
      })

      this.ablyClient.connection.on('disconnected', () => {
        this.ablyWasDisconnected = true
        console.log('[Ably] Disconnected. Reconnecting automatically...')
      })

      this.ablyClient.connection.on('suspended', () => {
        this.ablyWasDisconnected = true
      })

      this.ablyClient.connection.on('failed', (stateChange) => {
        this.ablyWasDisconnected = true
        console.warn('[Ably] Connection failed:', stateChange.reason)
        this.teardownRealtimeListener()
        this.scheduleAblyRecovery()
      })

      this.ablyChannel = this.ablyClient.channels.get(`site:${siteId}`)
      const channelWithEvents = this.ablyChannel as { on?: (ev: string, cb: () => void) => void }
      if (typeof channelWithEvents.on === 'function') {
        channelWithEvents.on('failed', () => {
          this.ablyWasDisconnected = true
          this.teardownRealtimeListener()
          this.scheduleAblyRecovery()
        })
      }

      // 1. Listen for instant remote management commands (e.g., WIPE, UPGRADE)
      this.ablyChannel.subscribe('remote_command', (message) => {
        const payload = message?.data as { deviceId?: string; command?: string } | undefined
        const currentDeviceId = persistentStore.get('sync.deviceId') as string
        if (payload?.deviceId && payload.deviceId !== currentDeviceId) {
          return
        }
        console.log('[Ably] Remote command notification received from cloud.')
        void this.pollCommands()
      })

      // 2. Listen for realtime metadata and attendance sync triggers
      this.ablyChannel.subscribe('sync_required', (message) => {
        const payload = message?.data as
          { deviceId?: string; targetDeviceId?: string; source?: string; type?: string } | undefined
        const currentDeviceId = persistentStore.get('sync.deviceId') as string
        if (payload?.targetDeviceId && payload.targetDeviceId !== currentDeviceId) {
          return
        }
        // Ignore self-echo when this device pushes attendance to prevent infinite sync loops.
        if (payload?.source === 'device_push' && payload.deviceId === currentDeviceId) {
          return
        }
        console.log('[Ably] Realtime sync notification received from cloud.')
        // Only an explicitly targeted Cloud device action should force this device to upload.
        // Generic site notifications remain pull-only to avoid every kiosk pushing at once.
        const isTargetedFullSync =
          payload?.source === 'cloud_device_action' && payload.targetDeviceId === currentDeviceId
        void this.performSync(!isTargetedFullSync)
      })
    } catch (err) {
      console.warn('[Ably] Failed to initialize Ably realtime client:', err)
    }
  }

  private clearAblyRetryTimer() {
    if (this.ablyRetryTimer) {
      clearTimeout(this.ablyRetryTimer)
      this.ablyRetryTimer = null
    }
  }

  private scheduleAblyRecovery() {
    if (this.suspended || !this.timer || this.ablyRetryTimer) return
    const delayMs = ABLY_RECOVERY_DELAYS_MS[Math.min(this.ablyRetryAttempt, ABLY_RECOVERY_DELAYS_MS.length - 1)]
    this.ablyRetryAttempt++
    console.log(
      `[Ably] Scheduling realtime re-initialization #${this.ablyRetryAttempt} in ${Math.round(delayMs / 1000)}s.`
    )
    this.ablyRetryTimer = setTimeout(() => {
      this.ablyRetryTimer = null
      if (!this.suspended && this.timer) {
        void this.initRealtimeListener()
      }
    }, delayMs)
  }

  private teardownRealtimeListener() {
    this.realtimeGeneration++
    this.clearAblyRetryTimer()
    this.ablyWasDisconnected = false
    if (this.ablyChannel) {
      try {
        this.ablyChannel.unsubscribe()
      } catch {
        // ignore
      }
      this.ablyChannel = null
    }

    if (this.ablyClient) {
      try {
        this.ablyClient.close()
      } catch {
        // ignore
      }
      this.ablyClient = null
    }
  }

  async start(options: { skipCatchUp?: boolean } = {}) {
    this.suspended = false
    this.stop()
    const generation = this.lifecycleGeneration

    const { enabled, remoteBaseUrl, siteId, deviceId, deviceToken, intervalMinutes, lastSyncedAt } =
      await this.getSyncConfig()
    if (generation !== this.lifecycleGeneration || this.suspended) return
    const hasPendingWipeAck = Boolean(persistentStore.get('sync.pendingWipeAck'))

    if (hasPendingWipeAck) {
      // A confirmed or in-progress wipe must never be followed by a catch-up sync.
      persistentStore.set('sync.enabled', false)
      if (remoteBaseUrl && deviceToken) {
        void this.pollCommands()
        this.commandTimer = setInterval(
          () => {
            void this.pollCommands()
          },
          15 * 60 * 1000
        )
      }
      return
    }

    if (!enabled || !remoteBaseUrl || !siteId || !deviceId || !deviceToken) {
      console.log('[Sync] Background Auto-Sync is disabled or device pairing is incomplete.')
      return
    }

    const intervalMs = Math.max(1, intervalMinutes) * 60 * 1000
    console.log(`[Sync] Starting Auto-Sync. Interval: ${intervalMinutes} minutes.`)

    this.timer = setInterval(() => {
      if (
        (!this.ablyClient ||
          this.ablyClient.connection?.state === 'failed' ||
          this.ablyClient.connection?.state === 'closed') &&
        !this.ablyRetryTimer
      ) {
        void this.initRealtimeListener()
      }
      void this.performSync()
    }, intervalMs)

    if (!options.skipCatchUp && this.shouldRunCatchUpSync(intervalMinutes, lastSyncedAt)) {
      console.log('[Sync] Scheduling a catch-up sync because the device is overdue.')
      this.scheduleCatchUpSync()
    }

    // Initialize instant realtime Ably push listener
    void this.initRealtimeListener()

    // Initial command poll on startup
    void this.pollCommands()

    // Fallback background command polling (every 15 minutes as safety net for offline recovery)
    this.commandTimer = setInterval(
      () => {
        void this.pollCommands()
      },
      15 * 60 * 1000
    )
  }

  stop() {
    this.lifecycleGeneration++
    this.clearCatchUpTimer()
    this.clearRetryTimer()
    this.consecutiveTransientFailures = 0
    this.ablyRetryAttempt = 0
    this.teardownRealtimeListener()
    this.pendingSyncRequested = false
    this.pendingPullRequested = false
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.commandTimer) {
      clearInterval(this.commandTimer)
      this.commandTimer = null
    }
  }

  private finalizeWipedCredentials() {
    clearDeviceCredentials()
    deleteStoreKey('sync.pendingWipeAck')
    if (this.commandTimer) {
      clearInterval(this.commandTimer)
      this.commandTimer = null
    }
    state.mainWindow?.webContents.send('sync:data-changed')
  }

  private async pollCommands() {
    const { enabled, remoteBaseUrl, deviceToken } = await this.getSyncConfig()
    const pendingWipeAck = persistentStore.get('sync.pendingWipeAck')
    const hasPendingWipeAck = Boolean(pendingWipeAck)
    if (this.suspended || (!enabled && !hasPendingWipeAck) || !remoteBaseUrl || !deviceToken) return
    if (this.isPollingCommands) return
    this.isPollingCommands = true

    try {
      if (typeof pendingWipeAck === 'string' && pendingWipeAck) {
        const receipt = persistentStore.get(`sync.commandReceipts.${pendingWipeAck}`) as
          { status: string; result: CommandResult } | undefined
        if (receipt?.status === 'completed') {
          const ackResult = await this.acknowledgeCommand(pendingWipeAck, receipt.status, receipt.result)
          if (ackResult !== 'retryable') {
            this.finalizeWipedCredentials()
            return
          }
        }
      }

      const response = await fetch(`${remoteBaseUrl.replace(/\/+$/, '')}/api/devices/commands`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${deviceToken}`,
          'User-Agent': 'Facenox-Desktop-Command-Poll'
        },
        signal: AbortSignal.timeout(10000)
      })

      if (!response.ok) {
        if (response.status === 401) {
          console.warn('[RemoteMgmt] Command polling received HTTP 401; stopping command poll timer.')
          if (this.commandTimer) {
            clearInterval(this.commandTimer)
            this.commandTimer = null
          }
        }
        return
      }

      const { commands } = (await response.json()) as { commands: DeviceCommand[] }
      if (!commands || commands.length === 0) return

      console.log(`[RemoteMgmt] Found ${commands.length} pending commands.`)

      for (const cmd of commands) {
        if (this.suspended) break
        await this.executeCommand(cmd)
        // WIPE disconnects and revokes this device. Do not execute commands
        // from the already-fetched batch after that terminal action.
        if (cmd.command === 'WIPE') break
      }
    } catch (error) {
      console.warn('[RemoteMgmt] Command polling failed:', error)
    } finally {
      this.isPollingCommands = false
    }
  }

  private async executeCommand(cmd: DeviceCommand) {
    console.log(`[RemoteMgmt] Executing command: ${cmd.command}.`)
    const receiptKey = `sync.commandReceipts.${cmd.id}`
    const previous = persistentStore.get(receiptKey) as { status: string; result: CommandResult } | undefined
    const retryableWipe = cmd.command === 'WIPE' && previous?.status !== 'completed'
    if (previous && !retryableWipe) {
      const ackResult = await this.acknowledgeCommand(cmd.id, previous.status, previous.result)
      if (cmd.command === 'WIPE' && previous.status === 'completed') {
        if (ackResult !== 'retryable') {
          this.finalizeWipedCredentials()
        } else {
          await this.start({ skipCatchUp: true })
        }
      }
      return
    }
    let localBackendHeaders: Record<string, string> | null = null
    if (cmd.command === 'WIPE') {
      localBackendHeaders = authHeaders()
      // Persist the wipe marker before disabling sync so startup cannot run a
      // catch-up sync if the process exits between these writes.
      persistentStore.set('sync.pendingWipeAck', cmd.id)
      persistentStore.set('sync.enabled', false)
      this.stop()
    }

    // Persist intent before any side effect. A WIPE left in processing is safe
    // to retry because hard reset is idempotent; other interrupted commands
    // remain failed for operator review.
    persistentStore.set(receiptKey, {
      status: cmd.command === 'WIPE' ? 'processing' : 'failed',
      result: { error: 'Command interrupted; outcome unknown. Operator review required.' }
    })
    let status = 'completed'
    let result: CommandResult = {}
    let wipeConfirmed = false

    try {
      switch (cmd.command) {
        case 'WIPE': {
          console.warn('[RemoteMgmt] REMOTE DATA WIPE RECEIVED. Executing programmatically.')
          this.isWiping = true
          try {
            this.abortController?.abort()
            await this.idlePromise
            const wipeResponse = await fetch(`${backendService.getUrl()}/attendance/wipe?hard=true`, {
              method: 'POST',
              headers: { ...localBackendHeaders!, 'Content-Type': 'application/json' },
              signal: AbortSignal.timeout(60000)
            })
            if (!wipeResponse.ok) {
              throw new Error(await readCommandError(wipeResponse, 'Wipe failed on this computer'))
            }
            const wipeBody = (await wipeResponse.json().catch(() => null)) as CommandResult | null
            if (wipeBody?.success !== true) {
              throw new Error(
                wipeBody?.error ||
                  wipeBody?.message ||
                  'The local service did not confirm that the wipe completed. Review this computer before using it again.'
              )
            }
            wipeConfirmed = true
            result = wipeBody
            // Sever org/site/key + sync timers immediately so background sync can
            // never re-pull wiped directory or face templates back onto the kiosk.
            // Device auth stays only until Cloud confirms the WIPE receipt.
            clearRemoteConnection({ preserveDeviceAuth: true })
            clearLocalSyncMetadata()
            this.stop()
            this.setLastSyncState({
              lastSyncedAt: null,
              lastSyncStatus: 'idle',
              lastSyncMessage: null
            })

            let localCleanupWarning: string | null = null
            try {
              const unpairResponse = await fetch(`${backendService.getUrl()}/attendance/unpair`, {
                method: 'POST',
                headers: localBackendHeaders!,
                signal: AbortSignal.timeout(10000)
              })
              if (!unpairResponse.ok) {
                localCleanupWarning = await readCommandError(
                  unpairResponse,
                  'Could not disconnect the local directory after wipe'
                )
              }
            } catch (error) {
              localCleanupWarning = error instanceof Error ? error.message : String(error)
            }

            state.mainWindow?.webContents.send('sync:directory-changed')
            state.mainWindow?.webContents.send('sync:policy-changed')
            if (localCleanupWarning) {
              console.error('[RemoteMgmt] Local directory cleanup failed after confirmed wipe:', localCleanupWarning)
              result = {
                ...wipeBody,
                warning: `Local data was wiped and Cloud sync was stopped, but local directory cleanup failed: ${localCleanupWarning}`
              }
            } else {
              result = wipeBody
            }
          } finally {
            this.isWiping = false
          }
          console.warn('[RemoteMgmt] LOCAL DATA WIPE COMPLETED.')

          const { dialog } = await import('electron')
          const parentWindow = state.mainWindow ?? undefined
          const options: Electron.MessageBoxOptions = {
            type: 'info',
            title: 'Data wiped',
            message: 'A remote wipe has been executed on this device.',
            detail:
              result.warning ?
                `Local attendance records and enrolled face templates were removed at the organization administrator's request. ${String(result.warning)}`
              : "Local attendance records and enrolled face templates were removed at the organization administrator's request.",
            buttons: ['OK']
          }
          if (parentWindow) {
            dialog.showMessageBox(parentWindow, options).catch(() => {})
          } else {
            dialog.showMessageBox(options).catch(() => {})
          }
          break
        }

        case 'UPGRADE': {
          console.log('[RemoteMgmt] Executing remote update check...')
          const updateInfo = await checkForUpdates(true) // force check
          if (updateInfo.isOffline) {
            status = 'failed'
            result = {
              error: 'Could not check for updates because this computer is offline.',
              latestVersion: updateInfo.latestVersion,
              hasUpdate: false
            }
          } else if (updateInfo.error) {
            status = 'failed'
            result = {
              error: `Could not check for updates: ${updateInfo.error}`,
              latestVersion: updateInfo.latestVersion,
              hasUpdate: false
            }
          } else if (updateInfo.hasUpdate) {
            notifyRenderer(state.mainWindow, updateInfo)
            result = {
              message: `Update found: v${updateInfo.latestVersion}. Notified local operator.`,
              latestVersion: updateInfo.latestVersion,
              hasUpdate: true
            }
          } else {
            result = {
              message: 'Device is already up to date.',
              latestVersion: updateInfo.latestVersion,
              hasUpdate: false
            }
          }
          break
        }

        case 'RESET_PIN': {
          console.warn('[RemoteMgmt] REMOTE PIN RESET RECEIVED. Resetting admin PIN and unlocking kiosk.')
          const security = (persistentStore.get('security') as Record<string, unknown>) || {}
          persistentStore.set('security', {
            ...security,
            adminPin: '1234',
            adminPinEnabled: false,
            requirePinToStopScan: false,
            lockoutUntil: 0,
            failedAttempts: 0
          })
          state.mainWindow?.webContents.send('security:pin-reset', {
            adminPin: '1234',
            adminPinEnabled: false
          })
          result = {
            message: 'PIN reset to default (1234) and lock disabled.'
          }
          break
        }

        default:
          console.warn(`[RemoteMgmt] Unknown command: ${cmd.command}`)
          status = 'failed'
          result = { error: 'Unknown command' }
      }
    } catch (error) {
      console.error(`[RemoteMgmt] Command ${cmd.command} failed:`, error)
      if (cmd.command === 'WIPE' && wipeConfirmed) {
        status = 'completed'
        result = {
          ...result,
          warning: `Local data was wiped and Cloud sync was stopped, but post-wipe cleanup failed: ${error instanceof Error ? error.message : String(error)}`
        }
      } else {
        status = 'failed'
        result = { error: error instanceof Error ? error.message : String(error) }
      }
    }

    persistentStore.set(receiptKey, { status, result })
    const ackResult = await this.acknowledgeCommand(cmd.id, status, result)
    if (cmd.command === 'WIPE') {
      if (status === 'completed' && ackResult !== 'retryable') {
        this.finalizeWipedCredentials()
      } else {
        // Keep Cloud sync disabled after any failed or unacknowledged wipe.
        // The command-only poller lets an admin retry without restoring wiped data.
        await this.start({ skipCatchUp: true })
      }
    }
  }

  private async acknowledgeCommand(
    commandId: string,
    status: string,
    result: CommandResult
  ): Promise<'acked' | 'terminal' | 'retryable'> {
    try {
      const { remoteBaseUrl, deviceToken } = await this.getSyncConfig()
      const response = await fetch(`${remoteBaseUrl.replace(/\/+$/, '')}/api/devices/commands/ack`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${deviceToken}`
        },
        body: JSON.stringify({
          commandId,
          status,
          result
        }),
        signal: AbortSignal.timeout(10000)
      })
      if (response.ok) return 'acked'
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        return 'terminal'
      }
      throw new Error(`Command acknowledgement failed: HTTP ${response.status}`)
    } catch (error) {
      console.warn('[RemoteMgmt] Failed to acknowledge command:', error)
      return 'retryable'
    }
  }

  private async pullMetadata(
    acknowledged: SyncAcknowledgements = emptyAcknowledgements(),
    applyPolicy: (policy?: Record<string, unknown> | null) => Promise<void> = (policy) => this.applyRemotePolicy(policy)
  ): Promise<{ success: boolean; message: string; retryable?: boolean }> {
    const { remoteBaseUrl, deviceToken, encryptionKey } = await this.getSyncConfig()
    if (!remoteBaseUrl || !deviceToken) {
      return {
        success: false,
        message: 'Missing remote connection configuration.',
        retryable: false
      }
    }

    try {
      console.log('[Sync] Triggering automatic metadata pull sync with cursor pagination...')
      let currentCursor: string | null = null
      let hasMorePages = true
      let pageCount = 0
      const MAX_PAGES = 100 // Up to 25,000 members safely bounded

      let accumulatedGroupsCount = 0
      let accumulatedMembersCount = 0
      let accumulatedEmbeddingsCount = 0
      let totalDecryptFailures = 0
      let totalBatchImportFailures = 0

      while (hasMorePages && pageCount < MAX_PAGES) {
        pageCount++
        let pullUrl = `${remoteBaseUrl.replace(/\/+$/, '')}/api/sync/pull?limit=250`
        if (currentCursor) {
          pullUrl += `&cursor=${encodeURIComponent(currentCursor)}`
        }

        const pullResponse = await fetch(pullUrl, {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${deviceToken}`,
            'User-Agent': 'Facenox-Desktop-Pull',
            'X-Facenox-Sync-Version': '2'
          },
          signal: this.requestSignal(30000)
        })

        if (!pullResponse.ok) {
          console.warn(`[Sync] Automatic remote metadata pull failed on page ${pageCount}: HTTP`, pullResponse.status)
          return {
            success: false,
            message: ` Remote metadata pull failed on page ${pageCount} (HTTP ${pullResponse.status}).`,
            retryable: !NON_RETRYABLE_STATUSES.has(pullResponse.status)
          }
        }

        const pullPayload = (await pullResponse.json()) as {
          schema_version: number
          removed_group_ids?: string[]
          removed_member_ids?: string[]
          groups: Array<Record<string, unknown>>
          members: Array<Record<string, unknown>>
          face_embeddings?: Array<FaceEmbedding>
          policy?: Record<string, unknown>
          has_more?: boolean
          next_cursor?: string | null
        }

        if (pullPayload.schema_version !== 2)
          throw new Error('Cloud must be updated before this desktop can sync safely.')
        if (pullPayload.policy && pageCount === 1) {
          await applyPolicy(pullPayload.policy)
        }

        const importResponse = await fetch(`${backendService.getUrl()}/attendance/import-metadata`, {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            groups: pullPayload.groups || [],
            members: pullPayload.members || [],
            prune_missing: false,
            acknowledged_groups: acknowledged.groups,
            acknowledged_members: acknowledged.members,
            accepted_groups: acknowledged.accepted.groups,
            accepted_members: acknowledged.accepted.members,
            removed_group_ids: pullPayload.removed_group_ids || [],
            removed_member_ids: pullPayload.removed_member_ids || []
          }),
          signal: this.requestSignal(30000)
        })

        if (!importResponse.ok) {
          console.warn(`[Sync] Automatic local metadata import failed on page ${pageCount}.`)
          return {
            success: false,
            message: ` Metadata pull succeeded on page ${pageCount} but local import failed.`
          }
        }

        const importResult = (await importResponse.json()) as {
          success?: boolean
          groups_count: number
          members_count: number
        }
        accumulatedGroupsCount += importResult.groups_count || 0
        accumulatedMembersCount += importResult.members_count || 0

        // Import face embeddings from cloud using batch endpoint for this page
        if (pullPayload.face_embeddings?.length) {
          const batchEmbeddings: Array<{
            person_id: string
            embedding_bytes: string
            embedding_dimension: number
            is_deleted: boolean
            sync_revision: number
            acknowledged_version?: number
            accepted_revision?: number
          }> = []

          for (const fe of pullPayload.face_embeddings) {
            try {
              if (!fe.is_deleted && !encryptionKey) throw new Error('Missing face encryption key.')
              const rawBytes =
                fe.is_deleted ? new Uint8Array() : decryptEmbedding(fe.embedding_encrypted, encryptionKey)
              const b64 = Buffer.from(rawBytes).toString('base64')
              batchEmbeddings.push({
                person_id: fe.person_id,
                embedding_bytes: b64,
                embedding_dimension: fe.embedding_dimension,
                is_deleted: fe.is_deleted,
                sync_revision: fe.sync_revision,
                acknowledged_version: acknowledged.faces[fe.person_id],
                accepted_revision: acknowledged.accepted.faces[fe.person_id]
              })
            } catch (err) {
              totalDecryptFailures++
              console.warn('[Sync] Failed to decrypt a face embedding:', err)
            }
          }

          if (batchEmbeddings.length > 0) {
            try {
              const embBatchResponse = await fetch(`${backendService.getUrl()}/attendance/import-embeddings-batch`, {
                method: 'POST',
                headers: authHeaders({ 'Content-Type': 'application/json' }),
                body: JSON.stringify({ embeddings: batchEmbeddings }),
                signal: this.requestSignal(30000)
              })
              if (!embBatchResponse.ok) throw new Error(`Face import failed: HTTP ${embBatchResponse.status}`)
              const embBatchResult = (await embBatchResponse.json()) as {
                imported_count?: number
                failed_count?: number
              }
              accumulatedEmbeddingsCount += embBatchResult.imported_count || 0
              totalDecryptFailures += embBatchResult.failed_count || 0
            } catch (batchErr) {
              console.warn('[Sync] Failed to post batch embeddings:', batchErr)
              totalBatchImportFailures += batchEmbeddings.length
            }
          }
        }

        if (pullPayload.has_more && pullPayload.next_cursor) {
          currentCursor = pullPayload.next_cursor
          hasMorePages = true
        } else {
          hasMorePages = false
        }
      }

      if (hasMorePages) throw new Error('Cloud roster exceeds the page limit; sync is incomplete.')
      let pullMsg = ` Pulled ${accumulatedGroupsCount} groups, ${accumulatedMembersCount} members.`
      if (accumulatedEmbeddingsCount > 0) {
        pullMsg += ` Imported ${accumulatedEmbeddingsCount} face templates.`
      }
      if (totalDecryptFailures > 0) {
        pullMsg += ` ${totalDecryptFailures} face templates could not be imported; retry or review sync conflicts.`
      }
      if (totalBatchImportFailures > 0) {
        pullMsg += ` ${totalBatchImportFailures} face templates failed to save locally; retrying.`
      }

      console.log(`[Sync] Automatic metadata pull completed (${pageCount} page${pageCount > 1 ? 's' : ''}).${pullMsg}`)
      state.mainWindow?.webContents.send('sync:directory-changed')
      state.mainWindow?.webContents.send('sync:data-changed')

      return {
        success: totalDecryptFailures === 0 && totalBatchImportFailures === 0,
        message: pullMsg,
        retryable: true
      }
    } catch (pullError) {
      const errMsg = pullError instanceof Error ? pullError.message : 'unknown'
      console.warn('[Sync] Automatic metadata pull failed:', pullError)
      const nonRetryable = errMsg.includes('Cloud must be updated') || errMsg.includes('exceeds the page limit')
      return {
        success: false,
        message: ` Metadata pull error: ${errMsg}`,
        retryable: !nonRetryable
      }
    }
  }

  async performSync(pullOnly = false) {
    if (this.isWiping) return { success: false, message: 'Sync is paused during a data wipe.' }
    if (this.suspended) return { success: false, message: 'Sync is paused for disconnect.' }
    if (this.isSyncing) {
      if (pullOnly) this.pendingPullRequested = true
      else this.pendingSyncRequested = true
      return { success: false, message: 'A sync is already running. Queued for re-sync.' }
    }
    this.isSyncing = true
    this.abortController = new AbortController()
    this.idlePromise = new Promise((resolve) => {
      this.finishSync = resolve
    })
    let config: Awaited<ReturnType<BackgroundSyncManager['getSyncConfig']>>
    try {
      config = await this.getSyncConfig()
    } catch (error) {
      this.abortController = null
      this.isSyncing = false
      this.finishSync?.()
      this.finishSync = null
      throw error
    }
    const { remoteBaseUrl, siteId, deviceId, deviceToken, lastSyncedAt } = config
    let encryptionKey = config.encryptionKey
    if (this.suspended || !remoteBaseUrl || !siteId || !deviceId || !deviceToken) {
      this.abortController = null
      this.isSyncing = false
      this.finishSync?.()
      this.finishSync = null
      return {
        success: false,
        message: this.suspended ? 'Sync is paused for disconnect.' : 'Device connection is incomplete.'
      }
    }
    const applyPolicy = this.createPolicyApplier()
    type QuotaDeferredReceipt = {
      member_ids: string[]
      current_people: number
      people_limit: number
      hard_cap: number | null
    }
    type PendingUpload = {
      deviceId: string
      siteId: string
      remoteBaseUrl: string
      exportedAt: string
      exportedSince?: string | null
      chunks: SyncPushPayload[]
      next: number
      acknowledged: SyncAcknowledgements
      deferredMembers?: string[]
      quotaDeferred?: QuotaDeferredReceipt
      rejected?: boolean
    }
    const removePendingFaceTemplates = (upload: PendingUpload): void => {
      let changed = false
      for (let chunkIndex = upload.next; chunkIndex < upload.chunks.length; chunkIndex++) {
        const chunk = upload.chunks[chunkIndex]
        const faces = chunk.attendance_export.face_embeddings
        if (!faces?.some((face) => !face.is_deleted)) continue

        upload.chunks[chunkIndex] = {
          ...chunk,
          attendance_export: {
            ...chunk.attendance_export,
            face_embeddings: faces.filter((face) => face.is_deleted)
          }
        }
        changed = true
      }
      if (changed) persistentStore.set('sync.pendingUpload', upload)
    }
    let pending = persistentStore.get('sync.pendingUpload') as PendingUpload | undefined
    if (
      pending &&
      (pending.deviceId !== deviceId || pending.siteId !== siteId || pending.remoteBaseUrl !== remoteBaseUrl)
    ) {
      // Never upload a previous organization's data to a new connection.
      pending = undefined
      persistentStore.set('sync.pendingUpload', null)
    }
    if (pending && persistentStore.get('sync.policy.faceTemplateSync') === false) {
      removePendingFaceTemplates(pending)
    }
    const acknowledged =
      pending?.acknowledged ??
      (persistentStore.get('sync.pendingAcknowledgements') as SyncAcknowledgements | undefined) ??
      emptyAcknowledgements()
    let pushError: string | null = null
    let pushStatus: number | undefined
    let rateLimitScheduled = false
    let exportedAt: string | null = null
    let pushed = false
    let deferredCount = 0
    let conflicts = 0
    let keyError: string | null = null
    const hadPendingOrRejectedUpload = Boolean(pending && (pending.rejected || pending.next < pending.chunks.length))
    if (!pullOnly) {
      this.clearRetryTimer()
    }
    try {
      if (!encryptionKey && persistentStore.get('sync.policy.faceTemplateSync') !== false) {
        try {
          const keyResponse = await fetch(`${remoteBaseUrl.replace(/\/+$/, '')}/api/device/key`, {
            headers: { Authorization: `Bearer ${deviceToken}` },
            signal: this.requestSignal(15000)
          })
          if (keyResponse.ok) {
            const keyPayload = (await keyResponse.json()) as {
              siteId?: string
              encryptionKey?: string | null
            }
            if (keyPayload.encryptionKey) {
              if (keyPayload.siteId !== siteId || Buffer.from(keyPayload.encryptionKey, 'base64').length !== 32) {
                throw new Error('Cloud returned an invalid site key.')
              }
              await setSecret('sync.encryptionKey', keyPayload.encryptionKey)
              encryptionKey = keyPayload.encryptionKey
            }
          } else if (keyResponse.status !== 404) {
            throw new Error(`Could not retrieve the site key: HTTP ${keyResponse.status}`)
          }
        } catch (error) {
          // A key-service failure must not hold non-biometric attendance hostage.
          keyError = error instanceof Error ? error.message : 'Face sync key unavailable.'
        }
      }
      if (!pullOnly) {
        try {
          if (!pending || pending.rejected) {
            const acceptedChunks = pending?.chunks.slice(0, pending.next) ?? []
            const exportUrl = `${backendService.getUrl()}/attendance/export${lastSyncedAt ? `?since=${encodeURIComponent(lastSyncedAt)}` : ''}`
            const response = await fetch(exportUrl, {
              method: 'POST',
              headers: authHeaders({ 'Content-Type': 'application/json' }),
              signal: this.requestSignal(60000)
            })
            if (!response.ok) throw new Error(`Local export failed: HTTP ${response.status}`)
            const attendance = normalizeAttendanceExportForRemote((await response.json()) as Record<string, unknown>)
            exportedAt = attendance.exported_at
            let faces: NonNullable<SyncPushPayload['attendance_export']['face_embeddings']> = []
            if (encryptionKey) {
              const faceResponse = await fetch(`${backendService.getUrl()}/attendance/export-embeddings`, {
                method: 'POST',
                headers: authHeaders(),
                signal: this.requestSignal(30000)
              })
              if (!faceResponse.ok) throw new Error('Could not export local face changes.')
              const data = (await faceResponse.json()) as {
                embeddings?: Array<{
                  person_id: string
                  embedding_bytes: string
                  embedding_dimension: number
                  is_deleted: boolean
                  sync_revision: number
                  version: number
                }>
              }
              faces = (data.embeddings || []).map((face) => ({
                person_id: face.person_id,
                embedding_dimension: face.embedding_dimension,
                embedding_encrypted:
                  face.is_deleted ? '' : encryptEmbedding(Buffer.from(face.embedding_bytes, 'base64'), encryptionKey),
                is_deleted: face.is_deleted,
                sync_revision: face.sync_revision,
                version: face.version,
                sync_dirty: true
              }))
            }
            const groups = attendance.groups.filter((g) => g.sync_dirty !== false)
            const members = attendance.members.filter((m) => m.sync_dirty !== false)
            const chunks = buildSyncChunks(
              {
                schema_version: 2,
                device_id: deviceId,
                site_id: siteId,
                app_version: getCurrentVersion(),
                exported_at: exportedAt!,
                attendance_export: { ...attendance, groups, members, face_embeddings: faces }
              },
              undefined,
              acceptedChunks
            )
            pending = {
              deviceId,
              siteId,
              remoteBaseUrl,
              exportedAt: exportedAt!,
              exportedSince: pending?.exportedSince ?? lastSyncedAt ?? null,
              chunks: [...acceptedChunks, ...chunks],
              next: acceptedChunks.length,
              acknowledged,
              deferredMembers: pending?.deferredMembers ?? [],
              quotaDeferred: pending?.quotaDeferred
            }
            persistentStore.set('sync.pendingUpload', pending)
          }
          exportedAt = pending.exportedAt
          if (
            pending.chunks
              .slice(pending.next)
              .some((chunk) => (chunk.attendance_export.deleted_sessions?.length ?? 0) > 0)
          ) {
            const capabilities = await fetch(`${remoteBaseUrl.replace(/\/+$/, '')}/api/sync/push`, {
              method: 'GET',
              headers: { Authorization: `Bearer ${deviceToken}` },
              signal: this.requestSignal(30000)
            })
            if (!capabilities.ok) {
              pushStatus = capabilities.status
              throw new Error(`Could not verify Cloud sync capabilities (HTTP ${capabilities.status}).`)
            }
            const supported = (await capabilities.json().catch(() => null)) as {
              capabilities?: { session_deletions?: boolean }
            } | null
            if (supported?.capabilities?.session_deletions !== true) {
              throw new Error('Update Facenox Cloud before syncing removed attendance visits. Deletions remain queued.')
            }
          }
          const deferredSet = new Set(pending.deferredMembers ?? [])
          for (let i = pending.next; i < pending.chunks.length; i++) {
            const payload = pending.chunks[i]
            const remote = await fetch(`${remoteBaseUrl.replace(/\/+$/, '')}/api/sync/push`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${deviceToken}`,
                'X-Sync-Chunk': pending.chunks.length > 1 ? 'true' : 'false',
                'X-Sync-Partial-Quota': 'true'
              },
              body: JSON.stringify(payload),
              signal: this.requestSignal(60000)
            })
            const responseText = await remote.text()
            let result: {
              message?: string
              error?: string
              retryAfterMs?: number
              conflicts?: number
              deleted_session_ids?: string[]
              accepted?: SyncAcknowledgements['accepted']
              quota_deferred?: {
                member_ids?: string[]
                current_people?: number
                people_limit?: number
                hard_cap?: number | null
              }
              policy?: Record<string, unknown>
            } = {}
            try {
              result = JSON.parse(responseText)
            } catch {
              /* HTTP error can contain text. */
            }
            if (remote.status === 429) {
              const retryMs = (result.retryAfterMs || 5000) + 500
              this.lastPushCompletedAt = Date.now()
              void this.triggerDebouncedSync(retryMs)
              rateLimitScheduled = true
              throw new Error(`Rate limit exceeded (HTTP 429). Retrying in ${Math.round(retryMs / 1000)}s.`)
            }
            if (!remote.ok) {
              pushStatus = remote.status
              if ([400, 402, 422].includes(remote.status)) {
                pending.rejected = true
                persistentStore.set('sync.pendingUpload', pending)
              }
              throw new Error(result.message || result.error || responseText || `HTTP ${remote.status}`)
            }
            const retiredIds = new Set(result.deleted_session_ids ?? [])
            if ((payload.attendance_export.deleted_sessions ?? []).some((row) => !retiredIds.has(row.id))) {
              throw new Error('Cloud did not confirm removed attendance visits. Deletions remain queued.')
            }
            const chunkDeferredIds =
              Array.isArray(result.quota_deferred?.member_ids) ?
                result.quota_deferred.member_ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
              : []
            for (const id of chunkDeferredIds) deferredSet.add(id)
            if (chunkDeferredIds.length > 0) {
              pending.deferredMembers = Array.from(deferredSet)
              if (
                typeof result.quota_deferred?.current_people === 'number' &&
                typeof result.quota_deferred?.people_limit === 'number'
              ) {
                pending.quotaDeferred = {
                  member_ids: pending.deferredMembers,
                  current_people: result.quota_deferred.current_people,
                  people_limit: result.quota_deferred.people_limit,
                  hard_cap: result.quota_deferred.hard_cap ?? null
                }
              }
            }
            for (const g of payload.attendance_export.groups) acknowledged.groups[g.id] = g.version
            for (const m of payload.attendance_export.members) {
              if (!deferredSet.has(m.person_id)) acknowledged.members[m.person_id] = m.version
            }
            for (const f of payload.attendance_export.face_embeddings || []) {
              if (!deferredSet.has(f.person_id)) acknowledged.faces[f.person_id] = f.version
            }
            if (result.accepted)
              for (const kind of ['groups', 'members', 'faces'] as const)
                Object.assign(acknowledged.accepted[kind], result.accepted[kind])
            conflicts += result.conflicts || 0
            pending.next = i + 1
            pending.acknowledged = acknowledged
            persistentStore.set('sync.pendingUpload', pending)
            await applyPolicy(result.policy)
            if (result.policy?.faceTemplateSync === false) {
              removePendingFaceTemplates(pending)
            }
          }
          const storedDeferred = persistentStore.get('sync.deferredMemberIds')
          const previouslyDeferred =
            Array.isArray(storedDeferred) ?
              storedDeferred.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : []
          const deferredIds = Array.from(deferredSet)
          if (deferredIds.length > 0 || previouslyDeferred.length > 0) {
            const pushedPeople = new Set<string>(previouslyDeferred)
            for (const chunk of pending.chunks) {
              for (const m of chunk.attendance_export.members) pushedPeople.add(m.person_id)
              for (const r of chunk.attendance_export.records) pushedPeople.add(r.person_id)
              for (const s of chunk.attendance_export.sessions) pushedPeople.add(s.person_id)
            }
            const acceptedIds = Array.from(pushedPeople).filter((id) => !deferredSet.has(id))
            const quotaStateRes = await fetch(`${backendService.getUrl()}/attendance/sync-quota-state`, {
              method: 'POST',
              headers: authHeaders({ 'Content-Type': 'application/json' }),
              body: JSON.stringify({
                deferred_person_ids: deferredIds,
                accepted_person_ids: acceptedIds,
                exported_since: pending.exportedSince ?? null
              }),
              signal: this.requestSignal(30000)
            })
            if (!quotaStateRes.ok) {
              throw new Error(`Could not persist deferred quota sync state: HTTP ${quotaStateRes.status}`)
            }
            persistentStore.set('sync.deferredMemberIds', deferredIds.length > 0 ? deferredIds : null)
            persistentStore.set(
              'sync.deferredQuotaSummary',
              deferredIds.length > 0 && pending.quotaDeferred ?
                {
                  currentPeople: pending.quotaDeferred.current_people,
                  peopleLimit: pending.quotaDeferred.people_limit
                }
              : null
            )
          }
          deferredCount = deferredIds.length
          pushed = true
          this.lastPushCompletedAt = Date.now()
        } catch (error) {
          pushError = error instanceof Error ? error.message : 'Upload failed.'
          if (rateLimitScheduled || pushError.includes('429') || pushError.includes('Rate limit')) {
            // When rate limited by Cloud, back off immediately without cascading into a pull.
            // Keep status non-alarming on the first automatic background retry so rapid scans stay calm.
            const keepQuietRetry = Boolean(this.timer) && this.consecutiveTransientFailures === 0
            if (this.timer) {
              this.consecutiveTransientFailures++
            }
            this.setLastSyncState({
              lastSyncStatus: keepQuietRetry ? 'idle' : 'error',
              lastSyncMessage: 'Cloud rate limit reached. Retrying automatically.'
            })
            return { success: false, message: pushError }
          }
        }
      }
      // Downloads must remain available during quota/validation/upload failures.
      if (this.suspended) return { success: false, message: 'Sync cancelled for disconnect.' }
      const pull = await this.pullMetadata(acknowledged, applyPolicy)
      const success = !pushError && !keyError && pull.success
      const message = [
        pushError ? `Upload failed: ${pushError.replace(/\.+$/, '')}.`
        : pullOnly ? 'Cloud updates downloaded.'
        : deferredCount > 0 ?
          `Snapshot synced (${deferredCount} local ${deferredCount === 1 ? 'member' : 'members'} held beyond Cloud quota).`
        : 'Snapshot synced.',
        pull.message,
        keyError ? `Face sync needs attention: ${keyError}` : '',
        conflicts ?
          `${conflicts} concurrent changes kept the Cloud revision. Local directory details are recorded in the audit log.`
        : ''
      ]
        .map((part) => part.trim())
        .filter(Boolean)
        .join(' ')
      if (pullOnly && hadPendingOrRejectedUpload && pull.success) {
        // Keep the unresolved upload failure visible until a full push clears pendingUpload.
        if (!pending?.rejected && this.timer) {
          void this.triggerDebouncedSync()
        }
      } else {
        this.setLastSyncState({
          ...(pushed && exportedAt ? { lastSyncedAt: exportedAt } : {}),
          lastSyncStatus: success ? 'success' : 'error',
          lastSyncMessage: message
        })
      }
      // A failed face import must not prevent newer attendance from uploading.
      // Keep directory acknowledgements separately until a successful pull.
      persistentStore.set('sync.pendingAcknowledgements', pull.success ? null : acknowledged)
      if (pushed) persistentStore.set('sync.pendingUpload', null)
      if (success) {
        if (!pullOnly || !hadPendingOrRejectedUpload) {
          this.consecutiveTransientFailures = 0
          this.clearRetryTimer()
        }
      } else {
        const nonRetryable =
          (pushStatus !== undefined && NON_RETRYABLE_STATUSES.has(pushStatus)) || pull.retryable === false
        if (!pullOnly && !nonRetryable && !rateLimitScheduled) {
          this.scheduleTransientRetry()
        }
      }
      return { success, message, syncedAt: pushed ? exportedAt || undefined : undefined }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Sync failed.'
      if (!this.suspended) {
        this.setLastSyncState({ lastSyncStatus: 'error', lastSyncMessage: message })
        if (!pullOnly) {
          this.scheduleTransientRetry()
        }
      }
      return { success: false, message }
    } finally {
      this.abortController = null
      this.isSyncing = false
      this.finishSync?.()
      this.finishSync = null
      const full = this.pendingSyncRequested
      const pull = this.pendingPullRequested
      this.pendingSyncRequested = this.pendingPullRequested = false
      if (!this.suspended && (full || pull)) void this.performSync(!full)
    }
  }

  async triggerDebouncedSync(delayMs = 3000) {
    const { enabled } = await this.getSyncConfig()
    if (!enabled || this.suspended) {
      return
    }

    const cooldownRemaining =
      this.lastPushCompletedAt > 0 ? Math.max(0, MIN_PUSH_INTERVAL_MS - (Date.now() - this.lastPushCompletedAt)) : 0
    const effectiveDelay = Math.max(delayMs, cooldownRemaining)

    console.log(`[Sync] Debounced sync triggered. Delaying execution by ${effectiveDelay}ms.`)
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
    }

    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      void this.performSync()
    }, effectiveDelay)
  }
}

export const syncManager = new BackgroundSyncManager()
