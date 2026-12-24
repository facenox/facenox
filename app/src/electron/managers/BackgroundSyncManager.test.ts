// @vitest-environment node

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encryptEmbedding } from './EmbeddingCrypto.js'
import type { SyncPushPayload } from '../../shared/syncContract.js'
import { checkForUpdates } from '../updater.js'

const mockStore: Record<string, unknown> = {}
const pendingUploadSnapshots: unknown[] = []

vi.mock('../persistentStore.js', () => ({
  getSecret: vi.fn(async (key: string) => (mockStore[key] as string) || ''),
  setSecret: vi.fn(async (key: string, val: string) => {
    mockStore[key] = val
  }),
  clearSecret: vi.fn((key: string) => {
    mockStore[key] = ''
  }),
  persistentStore: {
    get: vi.fn((key: string) => mockStore[key]),
    set: vi.fn((key: string, val: unknown) => {
      mockStore[key] = val
      if (key === 'sync.pendingUpload') pendingUploadSnapshots.push(structuredClone(val))
    })
  }
}))

vi.mock('../backendService.js', () => ({
  backendService: {
    getUrl: () => 'http://127.0.0.1:8000',
    getToken: () => 'mock-backend-token'
  }
}))

vi.mock('../State.js', () => ({
  state: {
    mainWindow: {
      webContents: {
        send: vi.fn()
      }
    }
  }
}))

vi.mock('../updater.js', () => ({
  getCurrentVersion: () => '1.0.0-test',
  checkForUpdates: vi.fn(),
  notifyRenderer: vi.fn()
}))

vi.mock('electron', () => ({
  dialog: {
    showMessageBox: vi.fn().mockResolvedValue({ response: 0 })
  }
}))

const mockRealtimeInstances: Array<{
  handlers: Record<string, Array<(arg?: unknown) => void>>
  connection: { state: string; on: ReturnType<typeof vi.fn>; off: ReturnType<typeof vi.fn> }
  close: ReturnType<typeof vi.fn>
}> = []
const mockRealtimeSubscriptions: Record<string, Array<(message?: { data?: unknown }) => void>> = {}

vi.mock('ably', () => {
  class MockRealtime {
    handlers: Record<string, Array<(arg?: unknown) => void>> = {}
    connection = {
      state: 'initialized',
      on: vi.fn((event: string, cb: (arg?: unknown) => void) => {
        ;(this.handlers[event] ??= []).push(cb)
      }),
      off: vi.fn()
    }
    channels = {
      get: vi.fn().mockReturnValue({
        subscribe: vi.fn((event: string, callback: (message?: { data?: unknown }) => void) => {
          ;(mockRealtimeSubscriptions[event] ??= []).push(callback)
        }),
        unsubscribe: vi.fn()
      })
    }
    close = vi.fn(() => {
      this.connection.state = 'closed'
    })
    constructor() {
      mockRealtimeInstances.push(this)
    }
  }

  return {
    Realtime: MockRealtime,
    default: {
      Realtime: MockRealtime
    }
  }
})

describe('BackgroundSyncManager', () => {
  const TEST_KEY = Buffer.alloc(32, 1).toString('base64')

  beforeEach(() => {
    vi.clearAllMocks()
    mockRealtimeInstances.length = 0
    pendingUploadSnapshots.length = 0
    for (const key of Object.keys(mockRealtimeSubscriptions)) delete mockRealtimeSubscriptions[key]
    vi.useFakeTimers()
    for (const k of Object.keys(mockStore)) delete mockStore[k]

    mockStore['sync.enabled'] = true
    mockStore['sync.remoteBaseUrl'] = 'https://cloud.facenox.test'
    mockStore['sync.siteId'] = 'site-test-123'
    mockStore['sync.deviceId'] = 'device-test-123'
    mockStore['sync.deviceToken'] = 'token-test-123'
    mockStore['sync.encryptionKey'] = TEST_KEY
    mockStore['sync.intervalMinutes'] = 15
    mockStore['sync.lastSyncedAt'] = null

    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('releases the in-flight sync lock if settings fail while loading async sync config', async () => {
    const storage = await import('../persistentStore.js')
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    vi.mocked(storage.persistentStore.get).mockImplementationOnce(() => {
      throw new Error('settings read failed')
    })

    await expect(manager.performSync()).rejects.toThrow('settings read failed')
    expect((manager as unknown as { isSyncing: boolean }).isSyncing).toBe(false)
    await expect(manager.suspend()).resolves.toBeUndefined()
  })

  it('does not restore sync after stop races with an async credential read', async () => {
    const storage = await import('../persistentStore.js')
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    let resolveToken!: (token: string) => void
    vi.mocked(storage.getSecret).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveToken = resolve
        })
    )

    const starting = manager.start({ skipCatchUp: true })
    manager.stop()
    resolveToken('token-test-123')
    await starting
    await vi.advanceTimersByTimeAsync(0)

    expect(fetch).not.toHaveBeenCalled()
    expect(mockRealtimeInstances).toHaveLength(0)
  })

  it('persists the confirmed location timezone through the authenticated local backend', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager() as unknown as {
      applyRemotePolicy(policy: { timezone?: string | null }): Promise<void>
    }
    mockStore['sync.organizationId'] = 'org-timezone'
    vi.mocked(fetch).mockResolvedValue(new Response('{}'))
    await manager.applyRemotePolicy({ timezone: 'Australia/Sydney' })
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8000/attendance/settings',
      expect.objectContaining({
        method: 'PUT',
        headers: expect.objectContaining({
          'X-Facenox-Token': 'mock-backend-token',
          'X-Facenox-Organization': 'org-timezone'
        }),
        body: JSON.stringify({ attendance_timezone: 'Australia/Sydney' })
      })
    )
  })

  it('applies the liveness requirement to the backend before publishing its policy', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager() as unknown as {
      applyRemotePolicy(policy: { forceLiveness: boolean }): Promise<void>
    }
    vi.mocked(fetch).mockResolvedValue(new Response('{}'))
    await manager.applyRemotePolicy({ forceLiveness: true })
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8000/attendance/settings/cloud-liveness',
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ force_liveness_detection: true })
      })
    )
    expect(mockStore['sync.policy.forceLiveness']).toBe(true)
    await manager.applyRemotePolicy({ forceLiveness: false })
    expect(mockStore['sync.policy.forceLiveness']).toBe(false)
  })

  it('applies a repeated policy only once within a sync run', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager() as unknown as {
      createPolicyApplier(): (policy?: Record<string, unknown> | null) => Promise<void>
    }
    vi.mocked(fetch).mockResolvedValue(new Response('{}'))
    const applyPolicy = manager.createPolicyApplier()
    const policy = { forceLiveness: true, timezone: 'Asia/Manila' }

    await applyPolicy(policy)
    await applyPolicy({ timezone: 'Asia/Manila', forceLiveness: true })

    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8000/attendance/settings',
      expect.objectContaining({ body: JSON.stringify({ attendance_timezone: 'Asia/Manila' }) })
    )
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8000/attendance/settings/cloud-liveness',
      expect.objectContaining({ body: JSON.stringify({ force_liveness_detection: true }) })
    )
  })

  it('does not publish enforced liveness when the backend rejects the policy', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager() as unknown as {
      applyRemotePolicy(policy: { forceLiveness: boolean }): Promise<void>
    }
    mockStore['sync.policy.forceLiveness'] = false
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 500 }))
    await expect(manager.applyRemotePolicy({ forceLiveness: true })).rejects.toThrow('liveness')
    expect(mockStore['sync.policy.forceLiveness']).toBe(false)
  })

  it('restores cached enforcement for offline startup without reading Cloud credentials', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    mockStore['sync.organizationId'] = 'offline-org'
    mockStore['sync.deviceId'] = 'offline-device'
    mockStore['sync.policy.forceLiveness'] = true
    vi.mocked(fetch).mockResolvedValue(new Response('{}'))
    await manager.restoreCachedPolicy()
    expect(fetch).toHaveBeenCalledWith(
      'http://127.0.0.1:8000/attendance/settings/cloud-liveness',
      expect.objectContaining({ body: JSON.stringify({ force_liveness_detection: true }) })
    )
  })

  it('does not claim successful timezone policy application when the backend rejects it', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager() as unknown as {
      applyRemotePolicy(policy: { timezone?: string | null }): Promise<void>
    }
    vi.mocked(fetch).mockResolvedValue(new Response('{}', { status: 422 }))
    await expect(manager.applyRemotePolicy({ timezone: 'invalid' })).rejects.toThrow('timezone')
  })

  it.each([
    [
      'disabled',
      {
        allowAutoExport: false,
        faceTemplateSync: false,
        dataRetentionDays: 17,
        peopleLimit: 123,
        auditLogExportLimit: 250
      }
    ],
    [
      'enabled',
      {
        allowAutoExport: true,
        faceTemplateSync: true,
        dataRetentionDays: 31,
        peopleLimit: 456,
        auditLogExportLimit: 501
      }
    ]
  ] as const)('applies generic %s policy fields to Desktop gates', async (_label, policy) => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager() as unknown as {
      applyRemotePolicy(policy: Record<string, unknown>): Promise<void>
    }

    await manager.applyRemotePolicy(policy)

    for (const [field, value] of Object.entries(policy)) {
      expect(mockStore[`sync.policy.${field}`]).toBe(value)
    }
  })

  it('resumes an interrupted upload with the same snapshot IDs without exporting again', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const records = Array.from({ length: 300 }, (_, index) => ({
      id: `resume-${index}`,
      person_id: 'person',
      group_id: 'group',
      timestamp: '2026-10-01T00:00:00Z',
      confidence: 0.9,
      is_manual: false
    }))
    const pushes: string[] = []
    let exports = 0
    let interrupt = true
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) {
        return new Response(JSON.stringify({ embeddings: [] }))
      }
      if (url.includes('/attendance/export')) {
        exports++
        return new Response(
          JSON.stringify({
            groups: [],
            members: [],
            records,
            sessions: [],
            exported_at: '2026-10-02T00:00:00Z'
          })
        )
      }
      if (url.includes('/api/sync/push')) {
        const payload = JSON.parse(String(init?.body)) as SyncPushPayload
        pushes.push(payload.snapshot_id)
        if (pushes.length === 2 && interrupt) throw new Error('Connection lost')
        return new Response(JSON.stringify({ ok: true, status: 'accepted' }))
      }
      if (url.includes('/api/sync/pull')) {
        return new Response(JSON.stringify({ schema_version: 2, groups: [], members: [] }))
      }
      return new Response(JSON.stringify({ groups_count: 0, members_count: 0 }))
    })
    expect((await new BackgroundSyncManager().performSync()).success).toBe(false)
    expect(mockStore['sync.lastSyncedAt']).toBeNull()
    expect(mockStore['sync.pendingUpload']).toMatchObject({ next: 1 })
    interrupt = false
    expect((await new BackgroundSyncManager().performSync()).success).toBe(true)
    expect(exports).toBe(1)
    expect(pushes).toHaveLength(3)
    expect(pushes[2]).toBe(pushes[1])
    expect(mockStore['sync.lastSyncedAt']).toBe('2026-10-02T00:00:00.000Z')
    expect(mockStore['sync.pendingUpload']).toBeNull()
  })

  it('keeps retirements queued for an older Cloud and resumes after capability support appears', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    let supported = false
    let confirmsDeletion = false
    let exports = 0
    const pushed: SyncPushPayload[] = []
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        exports++
        return Response.json({
          groups: [],
          members: [],
          records: [],
          sessions: [],
          deleted_sessions: [{ id: 'retired', person_id: 'p', group_id: 'g', date: '2026-10-01' }],
          exported_at: '2026-10-02T00:00:00Z'
        })
      }
      if (url.includes('/api/sync/push')) {
        if (init?.method === 'GET') {
          return supported ?
              Response.json({ capabilities: { session_deletions: true } })
            : new Response('Method Not Allowed', { status: 405 })
        }
        pushed.push(JSON.parse(String(init?.body)) as SyncPushPayload)
        return Response.json({
          ok: true,
          status: 'accepted',
          ...(confirmsDeletion ? { deleted_session_ids: ['retired'] } : {})
        })
      }
      if (url.includes('/api/sync/pull')) return Response.json({ schema_version: 2, groups: [], members: [] })
      return Response.json({ groups_count: 0, members_count: 0 })
    })
    expect((await new BackgroundSyncManager().performSync()).success).toBe(false)
    expect(pushed).toHaveLength(0)
    expect(mockStore['sync.lastSyncedAt']).toBeNull()
    expect(mockStore['sync.pendingUpload']).toMatchObject({ next: 0 })
    supported = true
    expect((await new BackgroundSyncManager().performSync()).success).toBe(false)
    expect(mockStore['sync.lastSyncedAt']).toBeNull()
    expect(mockStore['sync.pendingUpload']).toMatchObject({ next: 0 })
    confirmsDeletion = true
    expect((await new BackgroundSyncManager().performSync()).success).toBe(true)
    expect(exports).toBe(1)
    expect(pushed[0].attendance_export.deleted_sessions?.[0].id).toBe('retired')
    expect(pushed[1].snapshot_id).toBe(pushed[0].snapshot_id)
    expect(mockStore['sync.pendingUpload']).toBeNull()
    expect(mockStore['sync.lastSyncedAt']).toBe('2026-10-02T00:00:00.000Z')
  })

  it('exports the corrected roster after a quota rejection without advancing its watermark', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    let activePeople = 151
    let exports = 0
    const submitted: SyncPushPayload[] = []
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        exports++
        return Response.json({
          exported_at: '2026-10-02T00:00:00Z',
          records: [],
          sessions: [],
          groups: [
            {
              id: 'g',
              name: 'Work',
              created_at: '2026-01-01T00:00:00Z',
              is_active: true,
              settings: {}
            }
          ],
          members: Array.from({ length: 151 }, (_, i) => ({
            person_id: `p${i}`,
            group_id: 'g',
            name: `Member ${i}`,
            joined_at: '2026-01-01T00:00:00Z',
            is_active: i < activePeople
          }))
        })
      }
      if (url.includes('/api/sync/push')) {
        const payload = JSON.parse(String(init?.body)) as SyncPushPayload
        submitted.push(payload)
        return payload.attendance_export.members.filter((m) => m.is_active).length > 150 ?
            Response.json({ error: 'Remove excess local members.', code: 'PLAN_QUOTA_HARD_EXCEEDED' }, { status: 402 })
          : Response.json({ ok: true, status: 'accepted' })
      }
      if (url.includes('/api/sync/pull')) return Response.json({ schema_version: 2, groups: [], members: [] })
      if (url.includes('/attendance/import-metadata')) return Response.json({ groups_count: 0, members_count: 0 })
      throw new Error(`Unexpected request: ${url}`)
    })
    expect((await new BackgroundSyncManager().performSync()).success).toBe(false)
    expect(mockStore['sync.lastSyncedAt']).toBeNull()
    expect(mockStore['sync.pendingUpload']).toMatchObject({ rejected: true, next: 0 })
    activePeople = 149
    // Recreate the manager to exercise recovery from the persisted rejected batch.
    expect((await new BackgroundSyncManager().performSync()).success).toBe(true)
    expect(exports).toBe(2)
    expect(submitted[1].attendance_export.members.filter((m) => m.is_active)).toHaveLength(149)
    expect(submitted[1].snapshot_id).not.toBe(submitted[0].snapshot_id)
    expect(mockStore['sync.lastSyncedAt']).toBe('2026-10-02T00:00:00.000Z')
    expect(mockStore['sync.pendingUpload']).toBeNull()
  })

  it.each([400, 422])('refreshes a corrected export after HTTP %i rejects the snapshot', async (status) => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    let corrected = false
    let exports = 0
    const submissions: SyncPushPayload[] = []
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        exports++
        return Response.json({
          groups: [],
          members: [],
          sessions: [],
          exported_at: '2026-10-02T00:00:00Z',
          records: [
            {
              id: 'r',
              person_id: 'p',
              group_id: 'g',
              timestamp: '2026-10-01T08:00:00Z',
              confidence: 1,
              is_manual: true,
              notes: corrected ? 'corrected' : 'rejected'
            }
          ]
        })
      }
      if (url.includes('/api/sync/push')) {
        const payload = JSON.parse(String(init?.body)) as SyncPushPayload
        submissions.push(payload)
        return payload.attendance_export.records[0].notes === 'corrected' ?
            Response.json({ ok: true })
          : Response.json({ error: 'Review the snapshot.' }, { status })
      }
      if (url.includes('/api/sync/pull')) return Response.json({ schema_version: 2, groups: [], members: [] })
      if (url.includes('/attendance/import-metadata')) return Response.json({ groups_count: 0, members_count: 0 })
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new BackgroundSyncManager()
    expect((await manager.performSync()).success).toBe(false)
    expect(mockStore['sync.lastSyncedAt']).toBeNull()
    corrected = true
    expect((await manager.performSync()).success).toBe(true)
    expect(exports).toBe(2)
    expect(submissions[1].attendance_export.records[0].notes).toBe('corrected')
  })

  it.each([429, 503])('retains the original snapshot for retry after HTTP %i', async (status) => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    let exports = 0
    const snapshots: string[] = []
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        exports++
        return Response.json({
          groups: [],
          members: [],
          records: [],
          sessions: [],
          exported_at: '2026-10-02T00:00:00Z'
        })
      }
      if (url.includes('/api/sync/push')) {
        snapshots.push(JSON.parse(String(init?.body)).snapshot_id)
        return snapshots.length === 1 ?
            Response.json({ error: 'Retry shortly.' }, { status })
          : Response.json({ ok: true })
      }
      if (url.includes('/api/sync/pull')) return Response.json({ schema_version: 2, groups: [], members: [] })
      if (url.includes('/attendance/import-metadata')) return Response.json({ groups_count: 0, members_count: 0 })
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new BackgroundSyncManager()
    expect((await manager.performSync()).success).toBe(false)
    expect(mockStore['sync.pendingUpload']).not.toHaveProperty('rejected')
    expect((await manager.performSync()).success).toBe(true)
    expect(exports).toBe(1)
    expect(snapshots[1]).toBe(snapshots[0])
    manager.stop()
  })

  it('keeps accepted chunks and acknowledgements across rejection and a failed rebuild', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    mockStore['sync.lastSyncedAt'] = '2026-09-01T00:00:00Z'
    let corrected = false
    let failExport = false
    let failPull = true
    const exportUrls: string[] = []
    const submissions: SyncPushPayload[] = []
    const imports: Array<Record<string, unknown>> = []
    const records = () =>
      Array.from({ length: corrected ? 301 : 300 }, (_, i) => ({
        id: `r${i}`,
        person_id: 'p',
        group_id: 'g',
        confidence: 1,
        is_manual: false,
        timestamp: i === 299 && !corrected ? '2099-01-01T00:00:00Z' : '2026-10-01T08:00:00Z',
        notes: i === 0 && corrected ? 'new local correction' : null
      }))
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        exportUrls.push(url)
        if (failExport) return Response.json({ error: 'Unavailable' }, { status: 503 })
        return Response.json({
          exported_at: '2026-10-02T00:00:00Z',
          records: records(),
          sessions: [],
          groups: [
            {
              id: 'g',
              name: 'Group',
              created_at: '2026-01-01T00:00:00Z',
              is_active: true,
              settings: {},
              version: 4
            }
          ],
          members: [
            {
              person_id: 'p',
              group_id: 'g',
              name: 'Member',
              joined_at: '2026-01-01T00:00:00Z',
              is_active: true,
              version: 5
            }
          ]
        })
      }
      if (url.includes('/api/sync/push')) {
        const payload = JSON.parse(String(init?.body)) as SyncPushPayload
        submissions.push(payload)
        return payload.attendance_export.records.some((r) => r.timestamp.startsWith('2099')) ?
            Response.json({ error: 'Review clock.', code: 'CLOCK_REVIEW_REQUIRED' }, { status: 422 })
          : Response.json({
              ok: true,
              accepted: { groups: { g: 2 }, members: { p: 3 }, faces: {} }
            })
      }
      if (url.includes('/api/sync/pull'))
        return failPull ?
            Response.json({ error: 'Offline' }, { status: 503 })
          : Response.json({ schema_version: 2, groups: [], members: [] })
      if (url.includes('/attendance/import-metadata')) {
        imports.push(JSON.parse(String(init?.body)))
        return Response.json({ groups_count: 0, members_count: 0 })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new BackgroundSyncManager()
    expect((await manager.performSync()).success).toBe(false)
    expect(mockStore['sync.pendingUpload']).toMatchObject({ next: 1, rejected: true })
    expect(mockStore['sync.lastSyncedAt']).toBe('2026-09-01T00:00:00Z')
    corrected = true
    failExport = true
    expect((await manager.performSync()).success).toBe(false)
    expect(mockStore['sync.pendingUpload']).toMatchObject({ next: 1, rejected: true })
    failExport = false
    failPull = false
    expect((await new BackgroundSyncManager().performSync()).success).toBe(true)
    expect(exportUrls).toHaveLength(3)
    expect(exportUrls.every((url) => url.includes('since=2026-09-01T00%3A00%3A00Z'))).toBe(true)
    const replacement = submissions[2]
    expect(replacement.snapshot_id).not.toBe(submissions[0].snapshot_id)
    expect(replacement.snapshot_id).not.toBe(submissions[1].snapshot_id)
    expect(replacement.attendance_export.groups).toEqual([])
    expect(replacement.attendance_export.members).toEqual([])
    expect(replacement.attendance_export.records).toHaveLength(52)
    expect(replacement.attendance_export.records.find((r) => r.id === 'r0')?.notes).toBe('new local correction')
    expect(replacement.attendance_export.records.some((r) => r.id === 'r1')).toBe(false)
    expect(replacement.attendance_export.records.some((r) => r.id === 'r300')).toBe(true)
    expect(imports[0]).toMatchObject({
      acknowledged_groups: { g: 4 },
      acknowledged_members: { p: 5 },
      accepted_groups: { g: 2 },
      accepted_members: { p: 3 }
    })
    expect(mockStore['sync.lastSyncedAt']).toBe('2026-10-02T00:00:00.000Z')
    expect(mockStore['sync.pendingUpload']).toBeNull()
  })

  it.each(['push', 'pull'])('cancels a stalled timezone-policy request during %s on disconnect', async (source) => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    let reached!: () => void
    const atPolicy = new Promise<void>((resolve) => {
      reached = resolve
    })
    let policySignal: AbortSignal | null | undefined
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export'))
        return Response.json({
          groups: [],
          members: [],
          records: [],
          sessions: [],
          exported_at: '2026-10-02T00:00:00Z'
        })
      if (url.includes('/api/sync/push')) return Response.json({ ok: true, policy: { timezone: 'Asia/Manila' } })
      if (url.includes('/api/sync/pull'))
        return Response.json({
          schema_version: 2,
          groups: [],
          members: [],
          policy: { timezone: 'Asia/Manila' }
        })
      if (url.includes('/attendance/settings')) {
        policySignal = init?.signal
        reached()
        if (!policySignal) throw new Error('Timezone policy must have a cancellation signal')
        const signal = policySignal
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      throw new Error(`Unexpected request: ${url}`)
    })
    const manager = new BackgroundSyncManager()
    const sync = manager.performSync(source === 'pull')
    await atPolicy
    expect(policySignal).toBeInstanceOf(AbortSignal)
    await manager.suspend()
    expect(policySignal?.aborted).toBe(true)
    expect((await sync).success).toBe(false)
    expect((await manager.performSync()).message).toContain('stopped for disconnect')
    expect(mockStore['sync.lastSyncedAt']).toBeNull()
  })

  it('times out a stalled timezone-policy request without a disconnect', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('Timed out', 'TimeoutError')), ms)
      return controller.signal
    })
    vi.mocked(fetch).mockImplementation(async (_input, init) => {
      const signal = init?.signal
      if (!signal) throw new Error('Missing timeout signal')
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    const manager = new BackgroundSyncManager() as unknown as {
      applyRemotePolicy(policy: { timezone: string }): Promise<void>
    }
    const result = expect(manager.applyRemotePolicy({ timezone: 'Asia/Manila' })).rejects.toThrow('Timed out')
    expect(timeout).toHaveBeenCalledWith(15000)
    await vi.advanceTimersByTimeAsync(15000)
    await result
  })

  it('imports face tombstones without an encryption key', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    mockStore['sync.encryptionKey'] = ''
    let imported: unknown
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/sync/pull'))
        return new Response(
          JSON.stringify({
            schema_version: 2,
            groups: [],
            members: [],
            face_embeddings: [
              {
                person_id: 'revoked',
                is_deleted: true,
                embedding_encrypted: '',
                embedding_dimension: 512,
                sync_revision: 4
              }
            ]
          })
        )
      if (url.includes('/import-embeddings-batch')) {
        imported = JSON.parse(String(init?.body))
        return new Response(JSON.stringify({ imported_count: 1, failed_count: 0 }))
      }
      return new Response(JSON.stringify({ groups_count: 0, members_count: 0 }))
    })
    expect((await new BackgroundSyncManager().performSync(true)).success).toBe(true)
    expect(imported).toMatchObject({
      embeddings: [{ person_id: 'revoked', is_deleted: true, embedding_bytes: '' }]
    })
  })

  it('does not repeat a wipe when its acknowledgement fails, severs sync, and clears credentials on retry ack', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    let wipes = 0
    let unpairs = 0
    let acknowledgements = 0
    mockStore['sync.organizationId'] = 'org-test-123'
    mockStore['sync.pendingUpload'] = { sensitive: 'old local upload' }
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/devices/commands'))
        return new Response(
          JSON.stringify({
            commands: [{ id: 'command-once', command: 'WIPE' }]
          })
        )
      if (url.endsWith('/attendance/wipe?hard=true')) {
        wipes++
        return new Response(JSON.stringify({ success: true }))
      }
      if (url.endsWith('/attendance/unpair')) {
        unpairs++
        return new Response(JSON.stringify({ success: true }))
      }
      if (url.endsWith('/commands/ack')) {
        acknowledgements++
        if (acknowledgements === 1) {
          return new Response('Unavailable', { status: 503 })
        }
        return new Response('{}')
      }
      return new Response('{}')
    })
    const manager = new BackgroundSyncManager() as unknown as {
      pollCommands(): Promise<void>
      performSync(): Promise<{ success: boolean; message: string }>
    }
    // Exercise the polling entry point, including receipt loading on a new manager.
    await manager.pollCommands()
    expect(wipes).toBe(1)
    expect(unpairs).toBe(1)
    expect(mockStore['sync.commandReceipts.command-once']).toMatchObject({ status: 'completed' })
    expect(mockStore['sync.pendingUpload']).toBeUndefined()
    expect(mockStore['sync.enabled']).toBe(false)
    expect(mockStore['sync.organizationId']).toBe('')
    expect(mockStore['sync.siteId']).toBe('')
    expect(mockStore['sync.encryptionKey']).toBe('')
    expect(mockStore['sync.pendingWipeAck']).toBe('command-once')

    const resync = await manager.performSync()
    expect(resync).toEqual({ success: false, message: 'Device connection is incomplete.' })

    await (new BackgroundSyncManager() as unknown as { pollCommands(): Promise<void> }).pollCommands()
    expect(wipes).toBe(1)
    expect(unpairs).toBe(1)
    expect(acknowledgements).toBe(2)
    expect(mockStore['sync.deviceId']).toBe('')
    expect(mockStore['sync.deviceToken']).toBe('')
    expect(mockStore['sync.pendingWipeAck']).toBeUndefined()
  })

  it.each(['not JSON', 'null', '{}', '{"success":false}'])(
    'does not confirm a wipe for an unconfirmed response: %s',
    async (body) => {
      const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
      const { dialog } = await import('electron')
      let acknowledgement: { status?: string; result?: { error?: string } } | undefined
      vi.mocked(fetch).mockImplementation(async (input, init) => {
        const url = String(input)
        if (url.endsWith('/api/devices/commands'))
          return new Response(JSON.stringify({ commands: [{ id: 'command-unconfirmed', command: 'WIPE' }] }))
        if (url.endsWith('/attendance/wipe?hard=true')) return new Response(body)
        if (url.endsWith('/commands/ack')) {
          acknowledgement = JSON.parse(String(init?.body))
          return new Response('{}')
        }
        return new Response('{}')
      })

      await (new BackgroundSyncManager() as unknown as { pollCommands(): Promise<void> }).pollCommands()

      expect(acknowledgement).toMatchObject({ status: 'failed' })
      expect(acknowledgement?.result?.error).toContain('did not confirm')
      expect(dialog.showMessageBox).not.toHaveBeenCalled()
    }
  )

  it("reports the backend's partial-wipe explanation when the wipe fails", async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    let acknowledgement: { status?: string; result?: { error?: string } } | undefined
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/devices/commands'))
        return new Response(
          JSON.stringify({
            commands: [{ id: 'command-partial-wipe', command: 'WIPE' }]
          })
        )
      if (url.endsWith('/attendance/wipe?hard=true'))
        return new Response(
          JSON.stringify({
            detail:
              'Local attendance was cleared, but face templates could not be removed. Review this computer before using it again.'
          }),
          { status: 500 }
        )
      if (url.endsWith('/commands/ack')) {
        acknowledgement = JSON.parse(String(init?.body))
        return new Response('{}')
      }
      return new Response('{}')
    })

    await (new BackgroundSyncManager() as unknown as { pollCommands(): Promise<void> }).pollCommands()

    expect(acknowledgement).toMatchObject({ status: 'failed' })
    expect(acknowledgement?.result?.error).toContain('Local attendance was cleared')
    expect(acknowledgement?.result?.error).toContain('face templates could not be removed')
  })

  it('does not report an offline update check as already up to date', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    vi.mocked(checkForUpdates).mockResolvedValue({
      currentVersion: '1.0.0',
      latestVersion: '1.0.0',
      hasUpdate: false,
      isOffline: true,
      releaseUrl: '',
      releaseNotes: '',
      publishedAt: '',
      downloadUrl: null
    })
    let acknowledgement: { status?: string; result?: { error?: string } } | undefined
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/devices/commands'))
        return new Response(
          JSON.stringify({
            commands: [{ id: 'command-upgrade-offline', command: 'UPGRADE' }]
          })
        )
      if (url.endsWith('/commands/ack')) {
        acknowledgement = JSON.parse(String(init?.body))
        return new Response('{}')
      }
      return new Response('{}')
    })

    await (new BackgroundSyncManager() as unknown as { pollCommands(): Promise<void> }).pollCommands()

    expect(acknowledgement).toMatchObject({ status: 'failed' })
    expect(acknowledgement?.result?.error).toContain('offline')
  })

  it('reports an update-check error instead of already up to date', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    vi.mocked(checkForUpdates).mockResolvedValue({
      currentVersion: '1.0.0',
      latestVersion: '1.0.0',
      hasUpdate: false,
      error: 'The update check timed out.',
      releaseUrl: '',
      releaseNotes: '',
      publishedAt: '',
      downloadUrl: null
    })
    let acknowledgement: { status?: string; result?: { error?: string } } | undefined
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.endsWith('/api/devices/commands'))
        return new Response(
          JSON.stringify({
            commands: [{ id: 'command-upgrade-error', command: 'UPGRADE' }]
          })
        )
      if (url.endsWith('/commands/ack')) {
        acknowledgement = JSON.parse(String(init?.body))
        return new Response('{}')
      }
      return new Response('{}')
    })

    await (new BackgroundSyncManager() as unknown as { pollCommands(): Promise<void> }).pollCommands()

    expect(acknowledgement).toMatchObject({ status: 'failed' })
    expect(acknowledgement?.result?.error).toContain('timed out')
  })

  it('acquires a site key after upgrade without pairing again', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    mockStore['sync.encryptionKey'] = ''
    vi.mocked(fetch).mockImplementation(async (input) => {
      if (String(input).endsWith('/api/device/key')) {
        return new Response(JSON.stringify({ siteId: 'site-test-123', encryptionKey: TEST_KEY }))
      }
      if (String(input).includes('/api/sync/pull')) {
        return new Response(JSON.stringify({ schema_version: 2, groups: [], members: [] }))
      }
      return new Response(JSON.stringify({ groups_count: 0, members_count: 0 }))
    })
    expect((await new BackgroundSyncManager().performSync(true)).success).toBe(true)
    expect(mockStore['sync.encryptionKey']).toBe(TEST_KEY)
  })

  it('continues attendance uploads and reports partial failure when key delivery is unavailable', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    mockStore['sync.encryptionKey'] = ''
    let pushes = 0
    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/device/key')) return new Response('Unavailable', { status: 503 })
      if (url.includes('/attendance/export'))
        return new Response(
          JSON.stringify({
            groups: [],
            members: [],
            records: [],
            sessions: [],
            exported_at: '2026-10-02T00:00:00Z'
          })
        )
      if (url.includes('/api/sync/push')) {
        pushes++
        return new Response(JSON.stringify({ status: 'accepted' }))
      }
      if (url.includes('/api/sync/pull'))
        return new Response(
          JSON.stringify({
            schema_version: 2,
            groups: [],
            members: []
          })
        )
      return new Response(JSON.stringify({ groups_count: 0, members_count: 0 }))
    })
    const result = await new BackgroundSyncManager().performSync()
    expect(pushes).toBe(1)
    expect(result.success).toBe(false)
    expect(result.message).toContain('Face sync needs attention')
    expect(mockStore['sync.lastSyncedAt']).toBe('2026-10-02T00:00:00.000Z')
    expect(mockStore['sync.pendingUpload']).toBeNull()
  })

  it('targets Cloud manual sync to one device and keeps generic realtime notifications pull-only', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    vi.mocked(fetch).mockResolvedValue(Response.json({ commands: [] }))
    const performSync = vi.spyOn(manager, 'performSync').mockResolvedValue({ success: true, message: 'ok' })

    await manager.start({ skipCatchUp: true })
    await vi.advanceTimersByTimeAsync(0)

    const syncHandler = mockRealtimeSubscriptions.sync_required?.[0]
    expect(syncHandler).toBeDefined()
    syncHandler?.({ data: { targetDeviceId: 'another-device', source: 'cloud_device_action' } })
    expect(performSync).not.toHaveBeenCalled()

    syncHandler?.({ data: { targetDeviceId: 'device-test-123', source: 'cloud_device_action' } })
    syncHandler?.({ data: { type: 'POLICY_UPDATE' } })
    syncHandler?.({ data: { deviceId: 'another-device', source: 'device_push' } })
    syncHandler?.({ data: { deviceId: 'device-test-123', source: 'device_push' } })
    expect(performSync).toHaveBeenNthCalledWith(1, false)
    expect(performSync).toHaveBeenNthCalledWith(2, true)
    expect(performSync).toHaveBeenNthCalledWith(3, true)
    expect(performSync).toHaveBeenCalledTimes(3)

    manager.stop()
  })

  it('starts the fallback commandTimer and polls commands every 15 minutes', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()

    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: vi.fn().mockResolvedValue({ commands: [] })
    } as unknown as Response)

    await manager.start({ skipCatchUp: true })
    await vi.advanceTimersByTimeAsync(0)

    // On start, pollCommands() is called immediately
    expect(fetchMock).toHaveBeenCalledWith(
      'https://cloud.facenox.test/api/devices/commands',
      expect.objectContaining({ method: 'GET' })
    )

    fetchMock.mockClear()

    // Advance by 15 minutes -> commandTimer should trigger fallback pollCommands()
    await vi.advanceTimersByTimeAsync(15 * 60 * 1000)

    expect(fetchMock).toHaveBeenCalledWith(
      'https://cloud.facenox.test/api/devices/commands',
      expect.objectContaining({ method: 'GET' })
    )

    manager.stop()
  })

  it('handles corrupted embeddings gracefully with continue instead of aborting the whole batch', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()

    const validVector = new Uint8Array(512 * 4)
    const validCiphertext = encryptEmbedding(validVector, TEST_KEY)

    const pullPayload = {
      schema_version: 2,
      groups: [
        {
          id: 'g1',
          name: 'Group 1',
          created_at: '2026-03-01T00:00:00.000Z',
          is_active: true,
          settings: {}
        }
      ],
      members: [{ person_id: 'p1', name: 'Alice', is_active: true }],
      face_embeddings: [
        // 3 consecutive invalid ciphertexts
        { person_id: 'bad-1', embedding_encrypted: 'corrupt.data.here', embedding_dimension: 512 },
        { person_id: 'bad-2', embedding_encrypted: 'corrupt.data.here', embedding_dimension: 512 },
        { person_id: 'bad-3', embedding_encrypted: 'corrupt.data.here', embedding_dimension: 512 },
        // 4th is VALID! With the old break bug, this would be dropped. With continue, it must be imported!
        { person_id: 'valid-4', embedding_encrypted: validCiphertext, embedding_dimension: 512 }
      ]
    }

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/api/sync/pull')) {
        return {
          ok: true,
          status: 200,
          json: async () => pullPayload
        } as Response
      }
      if (url.includes('/attendance/import-metadata')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, groups_count: 1, members_count: 1 })
        } as Response
      }
      if (url.includes('/attendance/import-embeddings-batch')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ imported_count: 1 })
        } as Response
      }
      if (url.includes('/attendance/export')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [],
            members: [],
            records: [],
            sessions: [],
            exported_at: new Date().toISOString()
          })
        } as Response
      }
      if (url.includes('/attendance/export-embeddings')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ embeddings: [] })
        } as Response
      }
      if (url.includes('/api/sync/push')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, status: 'accepted' })
        } as Response
      }
      if (url.includes('/api/devices/commands')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ commands: [] })
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    })

    const result = await manager.performSync()

    expect(result.success).toBe(false)
    expect(result.message).toContain('3 face templates could not be imported')

    // Valid profiles are imported, but partial failure must never report success.
    const importEmbeddingsCall = vi
      .mocked(fetch)
      .mock.calls.find(([url]) => String(url).includes('/attendance/import-embeddings-batch'))
    expect(importEmbeddingsCall).toBeDefined()
    const requestOptions = importEmbeddingsCall?.[1] as { body?: string } | undefined
    const requestBody = JSON.parse(requestOptions?.body ?? '{}') as {
      embeddings: Array<{ person_id: string }>
    }
    expect(requestBody.embeddings).toHaveLength(1)
    expect(requestBody.embeddings[0].person_id).toBe('valid-4')
  })

  it('executes attendance export and push before pullMetadata so new local groups/members are registered on cloud', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()

    const callOrder: string[] = []

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) {
        callOrder.push('EXPORT_EMBEDDINGS')
        return {
          ok: true,
          status: 200,
          json: async () => ({ embeddings: [] })
        } as Response
      }
      if (url.includes('/attendance/export')) {
        callOrder.push('EXPORT_FROM_LOCAL_DB')
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [],
            members: [],
            records: [],
            sessions: [],
            exported_at: new Date().toISOString()
          })
        } as Response
      }
      if (url.includes('/api/sync/push')) {
        callOrder.push('PUSH_TO_CLOUD')
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, status: 'accepted' })
        } as Response
      }
      if (url.includes('/api/sync/pull')) {
        callOrder.push('PULL_FROM_CLOUD')
        return {
          ok: true,
          status: 200,
          json: async () => ({ schema_version: 2, groups: [], members: [] })
        } as Response
      }
      if (url.includes('/attendance/import-metadata')) {
        callOrder.push('IMPORT_TO_LOCAL_DB')
        return {
          ok: true,
          status: 200,
          json: async () => ({ groups_count: 0, members_count: 0 })
        } as Response
      }
      if (url.includes('/api/devices/commands')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ commands: [] })
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    })

    await manager.performSync()

    expect(callOrder).toEqual([
      'EXPORT_FROM_LOCAL_DB',
      'EXPORT_EMBEDDINGS',
      'PUSH_TO_CLOUD',
      'PULL_FROM_CLOUD',
      'IMPORT_TO_LOCAL_DB'
    ])
  })

  it('chunks large attendance exports (> 250 records) into multiple batched push requests', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()

    // Generate 600 records (should produce 3 chunks: 250, 250, 100)
    const generatedRecords = Array.from({ length: 600 }, (_, i) => ({
      id: `rec-${i}`,
      person_id: `person-${i % 10}`,
      member_id: `person-${i % 10}`,
      group_id: 'g1',
      timestamp: new Date(Date.now() - i * 60_000).toISOString(),
      confidence: 0.95,
      is_manual: false
    }))

    const pushCalls: Array<{ body: SyncPushPayload; headers: Record<string, string> }> = []

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/api/sync/pull')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ schema_version: 2, groups: [], members: [] })
        } as Response
      }
      if (url.includes('/attendance/import-metadata')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ groups_count: 0, members_count: 0 })
        } as Response
      }
      if (url.includes('/attendance/export-embeddings')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ embeddings: [] })
        } as Response
      }
      if (url.includes('/attendance/export')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            groups: [
              {
                id: 'g1',
                name: 'Group 1',
                created_at: '2026-03-01T00:00:00.000Z',
                is_active: true,
                settings: {}
              }
            ],
            members: [{ person_id: 'person-1', group_id: 'g1', name: 'Bob', is_active: true }],
            records: generatedRecords,
            sessions: [],
            exported_at: '2026-03-18T12:00:00.000Z'
          })
        } as Response
      }
      if (url.includes('/api/sync/push')) {
        pushCalls.push({
          body: JSON.parse(String(init?.body)) as SyncPushPayload,
          headers: (init?.headers ?? {}) as Record<string, string>
        })
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, status: 'accepted' })
        } as Response
      }
      if (url.includes('/api/devices/commands')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ commands: [] })
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    })

    const result = await manager.performSync()

    expect(result.success).toBe(true)

    // Exactly 3 chunks should have been pushed
    expect(pushCalls).toHaveLength(3)

    // Check chunk 1: 250 records, contains auxiliary metadata, header X-Sync-Chunk: true
    expect(pushCalls[0].body.attendance_export.records).toHaveLength(250)
    expect(pushCalls[0].body.attendance_export.groups).toHaveLength(1)
    expect(pushCalls[0].body.snapshot_id).toContain('part-1-of-3')
    expect(pushCalls[0].headers['X-Sync-Chunk']).toBe('true')

    // Check chunk 2: 250 records, groups empty to save bandwidth
    expect(pushCalls[1].body.attendance_export.records).toHaveLength(250)
    expect(pushCalls[1].body.attendance_export.groups).toHaveLength(0)
    expect(pushCalls[1].body.snapshot_id).toContain('part-2-of-3')
    expect(pushCalls[1].headers['X-Sync-Chunk']).toBe('true')

    // Check chunk 3: 100 records (remaining)
    expect(pushCalls[2].body.attendance_export.records).toHaveLength(100)
    expect(pushCalls[2].body.snapshot_id).toContain('part-3-of-3')
    expect(pushCalls[2].headers['X-Sync-Chunk']).toBe('true')
  })

  it('removes unsent face templates when chunk 1 disables face sync and keeps the sanitized batch for retry', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    const records = Array.from({ length: 251 }, (_, index) => ({
      id: `record-${index}`,
      person_id: `person-${index}`,
      member_id: `person-${index}`,
      group_id: 'g1',
      timestamp: '2026-10-01T12:00:00.000Z',
      confidence: 0.95,
      is_manual: false
    }))
    const embeddingBytes = Buffer.alloc(512 * 4).toString('base64')
    const embeddings = Array.from({ length: 102 }, (_, index) => ({
      person_id: `face-${index}`,
      embedding_bytes: index === 50 ? '' : embeddingBytes,
      embedding_dimension: 512,
      is_deleted: index === 50,
      sync_revision: index + 1,
      version: 1
    }))
    const pushCalls: SyncPushPayload[] = []

    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) {
        return Response.json({ embeddings })
      }
      if (url.includes('/attendance/export')) {
        return Response.json({
          groups: [
            {
              id: 'g1',
              name: 'Group 1',
              created_at: '2026-03-01T00:00:00.000Z',
              is_active: true,
              settings: {}
            }
          ],
          members: [
            {
              person_id: 'person-0',
              group_id: 'g1',
              name: 'Member 0',
              joined_at: '2026-03-01T00:00:00.000Z',
              is_active: true
            }
          ],
          records,
          sessions: [],
          exported_at: '2026-10-02T00:00:00.000Z'
        })
      }
      if (url.includes('/api/sync/push') && init?.method === 'POST') {
        pushCalls.push(JSON.parse(String(init.body)) as SyncPushPayload)
        if (pushCalls.length === 1) {
          return new Response(JSON.stringify({ policy: { faceTemplateSync: false } }), { status: 200 })
        }
        if (pushCalls.length === 2) {
          return new Response(JSON.stringify({ message: 'Temporary upload failure' }), { status: 500 })
        }
        return new Response(JSON.stringify({ ok: true, status: 'accepted' }), { status: 200 })
      }
      if (url.includes('/api/sync/pull')) {
        return Response.json({ schema_version: 2, groups: [], members: [], face_embeddings: [] })
      }
      if (url.includes('/attendance/import-metadata')) {
        return Response.json({ groups_count: 0, members_count: 0 })
      }
      return Response.json({})
    })

    const firstAttempt = await manager.performSync()
    expect(firstAttempt.success).toBe(false)
    expect(pushCalls).toHaveLength(2)
    expect(pushCalls[0].attendance_export.groups).toHaveLength(1)
    expect(pushCalls[0].attendance_export.members).toHaveLength(1)

    const secondChunk = pushCalls[1].attendance_export
    expect(secondChunk.records).toHaveLength(1)
    expect(secondChunk.face_embeddings?.filter((face) => !face.is_deleted)).toEqual([])
    expect(secondChunk.face_embeddings).toEqual([
      expect.objectContaining({ person_id: 'face-50', is_deleted: true, embedding_encrypted: '' })
    ])

    const persisted = pendingUploadSnapshots.at(-1) as {
      next: number
      chunks: SyncPushPayload[]
    }
    expect(persisted.next).toBe(1)
    expect(persisted.chunks[0].attendance_export.groups).toHaveLength(1)
    expect(persisted.chunks[0].attendance_export.members).toHaveLength(1)
    expect(persisted.chunks[1].attendance_export.records).toHaveLength(1)
    expect(persisted.chunks[1].attendance_export.face_embeddings?.every((face) => face.is_deleted)).toBe(true)
    expect(persisted.chunks[2].attendance_export.face_embeddings).toEqual([])

    const retryManager = new BackgroundSyncManager()
    expect((await retryManager.performSync()).success).toBe(true)
    expect(pushCalls).toHaveLength(4)
    for (const payload of pushCalls.slice(1)) {
      expect(payload.attendance_export.face_embeddings?.filter((face) => !face.is_deleted)).toEqual([])
    }
    expect(pushCalls[2].attendance_export.records).toHaveLength(1)
    expect(pushCalls[2].attendance_export.face_embeddings).toEqual([
      expect.objectContaining({ person_id: 'face-50', is_deleted: true, embedding_encrypted: '' })
    ])
    expect(mockStore['sync.pendingUpload']).toBeNull()

    manager.stop()
    retryManager.stop()
  })

  it('chunks large member lists (> 500 members) into multiple batched push requests', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    const membersList = Array.from({ length: 1200 }, (_, i) => ({
      person_id: `person-${i}`,
      group_id: 'group-1',
      name: `Member ${i}`,
      role: 'Student',
      is_active: true,
      joined_at: new Date().toISOString()
    }))

    const pushCalls: Array<{ body: SyncPushPayload; headers: Record<string, string> }> = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/attendance/export-embeddings')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ embeddings: [] })
        } as Response
      }
      if (url.includes('/attendance/export')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            exported_at: '2026-10-09T18:00:00.000Z',
            groups: [{ id: 'group-1', name: 'Grade 10', is_active: true }],
            members: membersList,
            sessions: [],
            records: [],
            settings: {
              late_threshold_minutes: 15,
              enable_location_tracking: false,
              confidence_threshold: 0.8,
              attendance_cooldown_seconds: 60,
              relog_cooldown_seconds: 60,
              enable_liveness_detection: false,
              max_recognition_faces_per_frame: 1,
              data_retention_days: 7
            }
          })
        } as Response
      }
      if (url.includes('/api/sync/pull')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            schema_version: 2,
            organization_id: 'org-1',
            site_id: 'site-test-123',
            synced_at: new Date().toISOString(),
            groups: [],
            members: [],
            face_embeddings: []
          })
        } as Response
      }
      if (url.includes('/api/sync/push')) {
        const body = JSON.parse(init?.body as string)
        pushCalls.push({
          body,
          headers: (init?.headers ?? {}) as Record<string, string>
        })
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true, status: 'accepted' })
        } as Response
      }
      if (url.includes('/api/devices/commands')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ commands: [] })
        } as Response
      }
      return { ok: true, status: 200, json: async () => ({}) } as Response
    })

    globalThis.fetch = fetchMock as unknown as typeof fetch

    const result = await manager.performSync()

    expect(result.success).toBe(true)
    // 1200 members / 500 per chunk = 3 chunks
    expect(pushCalls).toHaveLength(3)
    expect(pushCalls[0].body.attendance_export.members).toHaveLength(500)
    expect(pushCalls[0].body.snapshot_id).toContain('part-1-of-3')
    expect(pushCalls[1].body.attendance_export.members).toHaveLength(500)
    expect(pushCalls[1].body.snapshot_id).toContain('part-2-of-3')
    expect(pushCalls[2].body.attendance_export.members).toHaveLength(200)
    expect(pushCalls[2].body.snapshot_id).toContain('part-3-of-3')
  })

  it('retries transient upload failures with bounded backoff while started without waiting 15 minutes', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    let pushAttempts = 0

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/devices/commands')) return Response.json({ commands: [] })
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        return Response.json({
          exported_at: '2026-10-02T00:00:00Z',
          groups: [],
          members: [],
          records: [],
          sessions: []
        })
      }
      if (url.includes('/api/sync/push')) {
        pushAttempts++
        return pushAttempts === 1 ?
            Response.json({ error: 'Temporary outage' }, { status: 503 })
          : Response.json({ ok: true, status: 'accepted' })
      }
      if (url.includes('/api/sync/pull')) {
        return Response.json({ schema_version: 2, groups: [], members: [] })
      }
      if (url.includes('/attendance/import-metadata')) {
        return Response.json({ groups_count: 0, members_count: 0 })
      }
      return Response.json({})
    })

    await manager.start({ skipCatchUp: true })
    await manager.performSync()

    expect(pushAttempts).toBe(1)
    expect(mockStore['sync.lastSyncStatus']).toBe('error')

    // Bounded fast retry fires at 15s (much sooner than the 15-minute fallback timer).
    await vi.advanceTimersByTimeAsync(15_000)

    expect(pushAttempts).toBe(2)
    expect(mockStore['sync.lastSyncStatus']).toBe('success')
    manager.stop()
  })

  it('does not schedule fast retries for non-retryable 402 plan limit rejections', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    let pushAttempts = 0

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/devices/commands')) return Response.json({ commands: [] })
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        return Response.json({
          exported_at: '2026-10-02T00:00:00Z',
          groups: [],
          members: [],
          records: [],
          sessions: []
        })
      }
      if (url.includes('/api/sync/push')) {
        pushAttempts++
        return Response.json({ error: 'Plan limit exceeded', code: 'PLAN_QUOTA_HARD_EXCEEDED' }, { status: 402 })
      }
      if (url.includes('/api/sync/pull')) {
        return Response.json({ schema_version: 2, groups: [], members: [] })
      }
      if (url.includes('/attendance/import-metadata')) {
        return Response.json({ groups_count: 0, members_count: 0 })
      }
      return Response.json({})
    })

    await manager.start({ skipCatchUp: true })
    await manager.performSync()

    expect(pushAttempts).toBe(1)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(pushAttempts).toBe(1)
    manager.stop()
  })

  it('spaces debounced pushes past the 5s Cloud cooldown and avoids flashing error on first 429 retry', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    let pushCount = 0

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/devices/commands')) return Response.json({ commands: [] })
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        return Response.json({
          exported_at: '2026-10-02T00:00:00Z',
          groups: [],
          members: [],
          records: [],
          sessions: []
        })
      }
      if (url.includes('/api/sync/push')) {
        pushCount++
        if (pushCount === 2) {
          return Response.json({ error: 'Sync throttled', retryAfterMs: 5000 }, { status: 429 })
        }
        return Response.json({ ok: true, status: 'accepted' })
      }
      if (url.includes('/api/sync/pull')) {
        return Response.json({ schema_version: 2, groups: [], members: [] })
      }
      if (url.includes('/attendance/import-metadata')) {
        return Response.json({ groups_count: 0, members_count: 0 })
      }
      return Response.json({})
    })

    await manager.start({ skipCatchUp: true })
    await manager.performSync()
    expect(pushCount).toBe(1)

    // Triggering a debounced sync immediately after a completed push waits past the 5.5s cooldown.
    await manager.triggerDebouncedSync(3000)
    await vi.advanceTimersByTimeAsync(3500)
    expect(pushCount).toBe(1)
    await vi.advanceTimersByTimeAsync(2000)
    expect(pushCount).toBe(2)

    // First background 429 keeps status non-alarming ("idle") and recovers automatically after retryMs + 500ms.
    expect(mockStore['sync.lastSyncStatus']).toBe('idle')
    await vi.advanceTimersByTimeAsync(5500)
    expect(pushCount).toBe(3)
    expect(mockStore['sync.lastSyncStatus']).toBe('success')
    manager.stop()
  })

  it('keeps unresolved upload errors visible across pullOnly syncs and triggers resume catch-up', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()
    let pushCalls = 0

    mockStore['sync.lastSyncStatus'] = 'error'
    mockStore['sync.lastSyncMessage'] = 'Upload failed: Plan limit exceeded.'
    mockStore['sync.pendingUpload'] = {
      deviceId: 'device-test-123',
      siteId: 'site-test-123',
      remoteBaseUrl: 'https://cloud.facenox.test',
      exportedAt: '2026-10-02T00:00:00Z',
      chunks: [
        {
          snapshot_id: 'snap-1',
          attendance_export: { groups: [], members: [], records: [], sessions: [] }
        }
      ],
      next: 0,
      acknowledged: {
        groups: {},
        members: {},
        faces: {},
        accepted: { groups: {}, members: {}, faces: {} }
      },
      rejected: true
    }

    vi.mocked(fetch).mockImplementation(async (input) => {
      const url = String(input)
      if (url.endsWith('/api/devices/commands')) return Response.json({ commands: [] })
      if (url.includes('/api/sync/pull')) {
        return Response.json({ schema_version: 2, groups: [], members: [] })
      }
      if (url.includes('/attendance/import-metadata')) {
        return Response.json({ groups_count: 0, members_count: 0 })
      }
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        return Response.json({
          exported_at: '2026-10-02T00:00:00Z',
          groups: [],
          members: [],
          records: [],
          sessions: []
        })
      }
      if (url.includes('/api/sync/push')) {
        pushCalls++
        return Response.json({ ok: true, status: 'accepted' })
      }
      return Response.json({})
    })

    const pullResult = await manager.performSync(true)
    expect(pullResult.success).toBe(true)
    expect(mockStore['sync.lastSyncStatus']).toBe('error')
    expect(mockStore['sync.lastSyncMessage']).toBe('Upload failed: Plan limit exceeded.')

    await manager.handleSystemResume()
    await vi.advanceTimersByTimeAsync(3000)
    expect(pushCalls).toBe(1)
    expect(mockStore['sync.lastSyncStatus']).toBe('success')
    manager.stop()
  })

  it('tears down and re-initializes the Ably client with backoff after a terminal failed state', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const manager = new BackgroundSyncManager()

    vi.mocked(fetch).mockResolvedValue(Response.json({ commands: [] }))
    await manager.start({ skipCatchUp: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(mockRealtimeInstances).toHaveLength(1)

    const firstClient = mockRealtimeInstances[0]
    firstClient.connection.state = 'failed'
    for (const cb of firstClient.handlers.failed ?? []) {
      cb({ reason: { message: 'Connection limit exceeded' } })
    }
    expect(firstClient.close).toHaveBeenCalledTimes(1)

    // First recovery attempt fires after 30s and creates a fresh Ably client
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mockRealtimeInstances).toHaveLength(2)

    const secondClient = mockRealtimeInstances[1]
    secondClient.connection.state = 'connected'
    for (const cb of secondClient.handlers.connected ?? []) {
      cb()
    }

    // Backoff resets after successful connection, so a later failure recovers in 30s again
    secondClient.connection.state = 'failed'
    for (const cb of secondClient.handlers.failed ?? []) {
      cb({ reason: { message: 'Token revoked' } })
    }
    await vi.advanceTimersByTimeAsync(30_000)
    expect(mockRealtimeInstances).toHaveLength(3)

    // Stopping cancels any pending recovery timer
    mockRealtimeInstances[2].connection.state = 'failed'
    for (const cb of mockRealtimeInstances[2].handlers.failed ?? []) {
      cb({ reason: { message: 'Token revoked' } })
    }
    manager.stop()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(mockRealtimeInstances).toHaveLength(3)
  })

  it('persists deferred quota members across watermark advances and clears them once accepted', async () => {
    const { BackgroundSyncManager } = await import('./BackgroundSyncManager.js')
    const quotaCalls: Array<{
      deferred_person_ids: string[]
      accepted_person_ids: string[]
      exported_since: string | null
    }> = []
    const importedBodies: Array<{ acknowledged_members: Record<string, number> }> = []
    let upgraded = false
    let syncNumber = 0
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const url = String(input)
      if (url.includes('/attendance/export-embeddings')) return Response.json({ embeddings: [] })
      if (url.includes('/attendance/export')) {
        syncNumber++
        return Response.json({
          exported_at: syncNumber === 1 ? '2026-10-02T00:00:00Z' : '2026-10-03T00:00:00Z',
          groups: [{ id: 'g', name: 'Work', created_at: '2026-01-01T00:00:00Z', is_active: true, settings: {} }],
          members: [
            {
              person_id: 'p_valid',
              group_id: 'g',
              name: 'Valid',
              joined_at: '2026-01-01T00:00:00Z',
              is_active: true,
              version: 1
            },
            {
              person_id: 'p_over',
              group_id: 'g',
              name: 'Over',
              joined_at: '2026-01-01T00:00:00Z',
              is_active: true,
              version: 1
            }
          ],
          records: [
            {
              id: `r-${syncNumber}`,
              person_id: 'p_valid',
              group_id: 'g',
              timestamp: '2026-10-01T08:00:00Z',
              confidence: 1,
              is_manual: false
            }
          ],
          sessions: []
        })
      }
      if (url.includes('/api/sync/push')) {
        const headers = new Headers(init?.headers)
        expect(headers.get('X-Sync-Partial-Quota')).toBe('true')
        return upgraded ?
            Response.json({
              ok: true,
              status: 'accepted',
              accepted: { groups: { g: 1 }, members: { p_valid: 1, p_over: 1 }, faces: {} }
            })
          : Response.json({
              ok: true,
              status: 'partial_quota',
              accepted: { groups: { g: 1 }, members: { p_valid: 1 }, faces: {} },
              quota_deferred: {
                member_ids: ['p_over'],
                current_people: 12,
                people_limit: 10,
                hard_cap: 12
              }
            })
      }
      if (url.includes('/attendance/sync-quota-state')) {
        quotaCalls.push(JSON.parse(String(init?.body)))
        return Response.json({ success: true, message: 'ok' })
      }
      if (url.includes('/api/sync/pull')) return Response.json({ schema_version: 2, groups: [], members: [] })
      if (url.includes('/attendance/import-metadata')) {
        importedBodies.push(JSON.parse(String(init?.body)))
        return Response.json({ groups_count: 0, members_count: 0 })
      }
      throw new Error(`Unexpected request: ${url}`)
    })

    const manager = new BackgroundSyncManager()
    const first = await manager.performSync()
    expect(first.success).toBe(true)
    expect(mockStore['sync.lastSyncedAt']).toBe('2026-10-02T00:00:00.000Z')
    expect(mockStore['sync.deferredMemberIds']).toEqual(['p_over'])
    expect(mockStore['sync.deferredQuotaSummary']).toEqual({ currentPeople: 12, peopleLimit: 10 })
    expect(quotaCalls[0]).toEqual({
      deferred_person_ids: ['p_over'],
      accepted_person_ids: ['p_valid'],
      exported_since: null
    })
    expect(importedBodies[0].acknowledged_members).toEqual({ p_valid: 1 })

    upgraded = true
    const second = await manager.performSync()
    expect(second.success).toBe(true)
    expect(mockStore['sync.lastSyncedAt']).toBe('2026-10-03T00:00:00.000Z')
    expect(mockStore['sync.deferredMemberIds']).toBeNull()
    expect(mockStore['sync.deferredQuotaSummary']).toBeNull()
    expect(quotaCalls[1]).toEqual({
      deferred_person_ids: [],
      accepted_person_ids: ['p_over', 'p_valid'],
      exported_since: '2026-10-02T00:00:00.000Z'
    })
  })
})
