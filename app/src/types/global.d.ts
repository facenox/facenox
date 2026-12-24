import type {
  PersonRemovalResponse,
  DatabaseStatsResponse,
  SimilarityThresholdResponse,
  PersonUpdateResponse,
  PersonListResponse,
  DatabaseClearResponse
} from '@/types/recognition'
import type { UpdateInfo } from '@/types/updater'

declare global {
  interface FacenoxWSClientAPI {
    connect: (url?: string) => Promise<void>
    send: (msg: unknown) => void
    sendRequest: (action: string, payload?: unknown, timeoutMs?: number) => Promise<unknown>
    onMessage: (handler: (msg: Record<string, unknown>) => void) => () => void
    close: () => void
  }

  interface FacenoxVideoAPI {
    start: (opts?: {
      device?: number
      width?: number
      height?: number
      fps?: number
      annotate?: boolean
    }) => Promise<boolean>
    startFast: (opts?: {
      device?: number
      width?: number
      height?: number
      fps?: number
      annotate?: boolean
    }) => Promise<boolean>
    stop: () => Promise<boolean>
    pause: () => Promise<boolean>
    resume: () => Promise<boolean>
    setDevice: (device: number) => Promise<boolean>
    onFrame: (handler: (buf: ArrayBuffer | Uint8Array) => void) => () => void
    onEvent: (handler: (evt: Record<string, unknown>) => void) => () => void
    onWebSocketBroadcast: (handler: (evt: Record<string, unknown>) => void) => () => void
  }

  interface FacenoxElectronAPI {
    platform: string
    desktopEnv: string
    minimize: () => Promise<boolean>
    maximize: () => Promise<boolean>
    close: () => Promise<boolean>
    updateSplashProgress: (progress: number, detail?: string) => void
    updateSplashDataStep: (step: number, detail?: string) => void
    reportSplashRenderedProgress: (progress: number) => void
    onSplashProgress: (callback: (update: { progress: number; detail?: string }) => void) => () => void
    onMaximize: (callback: () => void) => () => void
    onUnmaximize: (callback: () => void) => () => void
    onRestore: (callback: () => void) => () => void
    onSystemResume: (callback: () => void) => () => void
    getSystemStats: () => Promise<{
      cpu: number
      memory: { total: number; free: number; appUsage: number }
    }>
    exportHealth: () => Promise<{ success: boolean; path: string }>
    getVersion: () => Promise<string>
    openDataDir: () => Promise<{ success: boolean; path: string; error?: string }>
    openInstallDir: () => Promise<{ success: boolean; path: string }>
    openLogFile: () => Promise<{ success: boolean; path: string; error?: string }>
    getOpenAtLogin: () => Promise<{ supported: boolean; openAtLogin: boolean }>
    setOpenAtLogin: (
      enabled: boolean
    ) => Promise<{ success: boolean; supported: boolean; openAtLogin: boolean; error?: string }>
    onAppReady: () => void
  }

  interface UpdaterAPI {
    checkForUpdates: (force?: boolean) => Promise<UpdateInfo>
    getVersion: () => Promise<string>
    openReleasePage: (url?: string) => Promise<boolean>
    onUpdateAvailable: (callback: (updateInfo: UpdateInfo) => void) => () => void
  }

  export interface DetectionOptions {
    model_type?: string
    confidence_threshold?: number
    nms_threshold?: number
    enableLiveness?: boolean
  }

  interface BackendAPI {
    getToken: () => Promise<string>
    checkAvailability: () => Promise<{
      available: boolean
      status?: number
      error?: string
    }>
    checkReadiness: () => Promise<{
      ready: boolean
      modelsLoaded: boolean
      error?: string
    }>
    getModels: () => Promise<
      Record<
        string,
        {
          name: string
          type: string
          version: string
          loaded: boolean
          size?: number
          accuracy?: number
        }
      >
    >
    getFaceStats: () => Promise<DatabaseStatsResponse>
    removePerson: (personId: string) => Promise<PersonRemovalResponse>
    updatePerson: (oldPersonId: string, newPersonId: string) => Promise<PersonUpdateResponse>
    getAllPersons: () => Promise<PersonListResponse>
    setThreshold: (threshold: number) => Promise<SimilarityThresholdResponse>
    clearDatabase: () => Promise<DatabaseClearResponse>
    postMultipart: (
      endpoint: string,
      files: Array<{
        name: string
        filename: string
        path?: string
        buffer?: ArrayBuffer
        mimeType: string
      }>,
      extraFields?: Record<string, string>
    ) => Promise<unknown>
  }

  interface BackendReadyAPI {
    isReady: () => Promise<boolean>
  }

  interface StoreAPI {
    get: (key: string) => Promise<unknown>
    set: (key: string, value: unknown) => Promise<boolean>
    delete: (key: string) => Promise<boolean>
    getAll: () => Promise<Record<string, unknown>>
    reset: () => Promise<boolean>
  }

  interface AssetsAPI {
    listRecognitionSounds: () => Promise<{ fileName: string; url: string }[]>
  }

  interface SyncAPI {
    getConfig: (options?: { includeCounts?: boolean }) => Promise<{
      enabled: boolean
      remoteBaseUrl: string
      organizationId: string
      organizationName: string
      siteId: string
      siteName: string
      deviceId: string
      deviceName: string
      intervalMinutes: number
      lastSyncedAt: string | null
      lastSyncStatus: 'idle' | 'success' | 'error'
      lastSyncMessage: string | null
      connected: boolean
      wasEverPaired?: boolean
      allowKioskDirectoryManagement?: boolean
      deferredMembersCount?: number
      deferredQuota?: {
        currentPeople: number
        peopleLimit: number
      }
      allowAutoExport?: boolean
      auditLogExportLimit?: number | null
      organizationSlug?: string | null
      credentialError?: string | null
      forceLiveness?: boolean
      policyReady?: boolean
      policyOverrides?: {
        trackCheckout?: boolean
        lateThresholdEnabled?: boolean
        lateThresholdMinutes?: number
        attendanceCooldownSeconds?: number
        dataRetentionDays?: number
        peopleLimit?: number
      }
      unsyncedRecordsCount?: number
      unsyncedSessionsCount?: number
    }>
    updateConfig: (updates: {
      enabled?: boolean
      remoteBaseUrl?: string
      deviceName?: string
      intervalMinutes?: number
    }) => Promise<{
      enabled: boolean
      remoteBaseUrl: string
      organizationId: string
      organizationName: string
      siteId: string
      siteName: string
      deviceId: string
      deviceName: string
      intervalMinutes: number
      lastSyncedAt: string | null
      lastSyncStatus: 'idle' | 'success' | 'error'
      lastSyncMessage: string | null
      connected: boolean
      unsyncedRecordsCount?: number
      unsyncedSessionsCount?: number
    }>
    pairDevice: (input: { remoteBaseUrl?: string; pairingCode: string; deviceName?: string }) => Promise<{
      success: boolean
      message?: string
      error?: string
      initialSyncSucceeded?: boolean
      config?: {
        enabled: boolean
        remoteBaseUrl: string
        organizationId: string
        organizationName: string
        siteId: string
        siteName: string
        deviceId: string
        deviceName: string
        intervalMinutes: number
        lastSyncedAt: string | null
        lastSyncStatus: 'idle' | 'success' | 'error'
        lastSyncMessage: string | null
        connected: boolean
        unsyncedRecordsCount?: number
        unsyncedSessionsCount?: number
      }
    }>
    initiateReversePairing: (input?: { remoteBaseUrl?: string; deviceName?: string; forceNew?: boolean }) => Promise<{
      success: boolean
      error?: string
      retryAfterSeconds?: number
      data?: {
        deviceCode: string
        userCode: string
        verificationUri: string
        verificationUriComplete: string
        expiresIn: number
        interval: number
      }
    }>
    pollDeviceAuthorization: (input: { remoteBaseUrl?: string; deviceCode: string; deviceName?: string }) => Promise<{
      status: 'pending' | 'approved' | 'expired' | 'claimed' | 'denied' | 'error' | 'network_error'
      slowDown?: boolean
      retryAfterSeconds?: number
      success?: boolean
      message?: string
      error?: string
      initialSyncSucceeded?: boolean
      config?: {
        enabled: boolean
        remoteBaseUrl: string
        organizationId: string
        organizationName: string
        siteId: string
        siteName: string
        deviceId: string
        deviceName: string
        intervalMinutes: number
        lastSyncedAt: string | null
        lastSyncStatus: 'idle' | 'success' | 'error'
        lastSyncMessage: string | null
        connected: boolean
        unsyncedRecordsCount?: number
        unsyncedSessionsCount?: number
      }
    }>
    disconnectDevice: (options?: { clearLocalData?: boolean }) => Promise<{
      success: boolean
      warning?: string | null
      config: {
        enabled: boolean
        remoteBaseUrl: string
        organizationId: string
        organizationName: string
        siteId: string
        siteName: string
        deviceId: string
        deviceName: string
        intervalMinutes: number
        lastSyncedAt: string | null
        lastSyncStatus: 'idle' | 'success' | 'error'
        lastSyncMessage: string | null
        connected: boolean
        unsyncedRecordsCount?: number
        unsyncedSessionsCount?: number
      }
    }>
    getLocalDirectorySummary: () => Promise<{
      success: boolean
      error?: string
      counts?: {
        groups: number
        members: number
        records: number
        sessions: number
      }
    }>
    migrateLocalDirectory: () => Promise<{
      success: boolean
      error?: string
      paired?: boolean
      initialSyncSucceeded?: boolean
      message?: string
      config: {
        enabled: boolean
        remoteBaseUrl: string
        organizationId: string
        organizationName: string
        siteId: string
        siteName: string
        deviceId: string
        deviceName: string
        intervalMinutes: number
        lastSyncedAt: string | null
        lastSyncStatus: 'idle' | 'success' | 'error'
        lastSyncMessage: string | null
        connected: boolean
        unsyncedRecordsCount?: number
        unsyncedSessionsCount?: number
      }
    }>
    resetLocalDirectory: () => Promise<{
      success: boolean
      error?: string
      paired?: boolean
      initialSyncSucceeded?: boolean
      message?: string
      config: {
        enabled: boolean
        remoteBaseUrl: string
        organizationId: string
        organizationName: string
        siteId: string
        siteName: string
        deviceId: string
        deviceName: string
        intervalMinutes: number
        lastSyncedAt: string | null
        lastSyncStatus: 'idle' | 'success' | 'error'
        lastSyncMessage: string | null
        connected: boolean
        unsyncedRecordsCount?: number
        unsyncedSessionsCount?: number
      }
    }>
    cancelPendingPairing: () => Promise<{ success: boolean }>
    exportData: (password: string) => Promise<{
      success: boolean
      canceled?: boolean
      filePath?: string
      error?: string
    }>
    pickImportFile: () => Promise<{
      canceled: boolean
      filePath?: string
      error?: string
    }>
    importData: (
      password: string,
      filePath: string,
      overwrite?: boolean
    ) => Promise<{
      success: boolean
      canceled?: boolean
      message?: string
      error?: string
    }>
    restartManager: () => Promise<{
      success: boolean
      config: {
        enabled: boolean
        remoteBaseUrl: string
        organizationId: string
        organizationName: string
        siteId: string
        siteName: string
        deviceId: string
        deviceName: string
        intervalMinutes: number
        lastSyncedAt: string | null
        lastSyncStatus: 'idle' | 'success' | 'error'
        lastSyncMessage: string | null
        connected: boolean
      }
    }>
    triggerNow: () => Promise<{
      success: boolean
      message: string
      syncedAt?: string
    }>
    triggerDebouncedSync: () => Promise<void>
    onDataChanged: (callback: () => void) => () => void
    onDirectoryChanged: (callback: () => void) => () => void
    onPolicyChanged: (callback: () => void) => () => void
  }

  interface AutoExportAPI {
    getConfig: () => Promise<{
      enabled: boolean
      time: string
      directory: string
      format: 'individual_csvs' | 'combined_csv'
      lastExportedDate: string | null
    }>
    updateConfig: (
      updates: Partial<{
        enabled: boolean
        time: string
        directory: string
        format: 'individual_csvs' | 'combined_csv'
        lastExportedDate: string | null
      }>
    ) => Promise<{
      enabled: boolean
      time: string
      directory: string
      format: 'individual_csvs' | 'combined_csv'
      lastExportedDate: string | null
    }>
    triggerNow: (targetDate?: string) => Promise<boolean>
    selectDirectory: () => Promise<{ canceled: boolean; path: string | null }>
    openDirectory: () => Promise<{ success: boolean; path: string }>
  }

  interface BackendServiceAPI {
    saveFaceDatabase: (databaseData: Record<string, number[]>) => Promise<unknown>
    loadFaceDatabase: () => Promise<unknown>
    removeFacePerson: (personId: string) => Promise<unknown>
    getAllFacePersons: () => Promise<unknown>
    backend_ready: BackendReadyAPI
    backend: BackendAPI
    store: StoreAPI
    updater: UpdaterAPI
    assets: AssetsAPI
    sync: SyncAPI
    autoExport: AutoExportAPI
    security?: SecurityAPI
  }

  interface SecurityAPI {
    onPinReset: (callback: (data?: { adminPin?: string; adminPinEnabled?: boolean }) => void) => () => void
  }

  interface Window {
    facenoxWS?: FacenoxWSClientAPI
    facenoxVideo?: FacenoxVideoAPI
    facenoxElectron?: FacenoxElectronAPI
    electronAPI: BackendServiceAPI
    __facenoxOffFrame?: () => void
  }
}
