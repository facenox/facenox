import { waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultSettings } from '@/services/persistentSettingsDefaults'
import { LEGACY_DEFAULT_RECOVERY_KEY } from '@/utils/recoveryKey'

const mockPersistentSettings = {
  getQuickSettings: vi.fn(),
  getAudioSettings: vi.fn(),
  getUIState: vi.fn(),
  getSecuritySettings: vi.fn(),
  setUIState: vi.fn().mockResolvedValue(undefined),
  setQuickSettings: vi.fn().mockResolvedValue(undefined),
  setAudioSettings: vi.fn().mockResolvedValue(undefined),
  setSecuritySettings: vi.fn().mockResolvedValue(undefined)
}

vi.mock('@/services/PersistentSettingsService', () => ({
  persistentSettings: mockPersistentSettings
}))

async function loadStore() {
  vi.resetModules()
  const module = await import('@/components/main/stores/uiStore')
  return module.useUIStore
}

describe('uiStore', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockPersistentSettings.getQuickSettings.mockResolvedValue({
      cameraMirrored: true,
      showRecognitionNames: true
    })
    mockPersistentSettings.getAudioSettings.mockResolvedValue({
      recognitionSoundEnabled: true,
      recognitionSoundUrl: './assets/sounds/Recognition_Success.wav'
    })
    mockPersistentSettings.getUIState.mockResolvedValue({
      hasSeenIntro: false,
      antiSpoofDetectionInfoDismissed: false,
      sidebarCollapsed: false,
      sidebarWidth: 300
    })
    mockPersistentSettings.getSecuritySettings.mockResolvedValue({
      adminPinEnabled: false,
      adminPin: '1234'
    })
  })

  it('does not include a shared recovery key in persistent settings defaults', () => {
    expect(defaultSettings.security.recoveryKey).toBeUndefined()
  })

  it('generates and persists a cryptographically formatted recovery key for a fresh profile', async () => {
    const useUIStore = await loadStore()
    await waitFor(() => expect(useUIStore.getState().isHydrated).toBe(true))

    const recoveryKey = useUIStore.getState().recoveryKey
    expect(recoveryKey).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/)
    expect(recoveryKey).not.toBe(LEGACY_DEFAULT_RECOVERY_KEY)
    await waitFor(() => {
      expect(mockPersistentSettings.setSecuritySettings).toHaveBeenCalledWith(expect.objectContaining({ recoveryKey }))
    })
  })

  it('replaces and persists the legacy default recovery key without changing other security settings', async () => {
    mockPersistentSettings.getSecuritySettings.mockResolvedValue({
      adminPinEnabled: true,
      adminPin: '9876',
      recoveryKey: LEGACY_DEFAULT_RECOVERY_KEY
    })

    const useUIStore = await loadStore()
    await waitFor(() => expect(useUIStore.getState().isHydrated).toBe(true))

    const state = useUIStore.getState()
    expect(state.recoveryKey).not.toBe(LEGACY_DEFAULT_RECOVERY_KEY)
    expect(state.adminPinEnabled).toBe(true)
    expect(state.adminPin).toBe('9876')
    await waitFor(() => {
      expect(mockPersistentSettings.setSecuritySettings).toHaveBeenCalledWith(
        expect.objectContaining({ recoveryKey: state.recoveryKey })
      )
    })
  })

  it('preserves a custom recovery key when hydrating settings', async () => {
    const customRecoveryKey = 'ABCD-2345'
    mockPersistentSettings.getSecuritySettings.mockResolvedValue({
      adminPinEnabled: true,
      adminPin: '9876',
      recoveryKey: customRecoveryKey
    })

    const useUIStore = await loadStore()
    await waitFor(() => expect(useUIStore.getState().isHydrated).toBe(true))

    expect(useUIStore.getState().recoveryKey).toBe(customRecoveryKey)
    expect(mockPersistentSettings.setSecuritySettings).toHaveBeenCalledWith(
      expect.objectContaining({ recoveryKey: customRecoveryKey })
    )
  })

  it('setQuickSettings supports direct objects and updater functions', async () => {
    const useUIStore = await loadStore()
    await waitFor(() => expect(useUIStore.getState().isHydrated).toBe(true))

    useUIStore.getState().setQuickSettings({
      cameraMirrored: false,
      showRecognitionNames: false
    })
    await waitFor(() => {
      expect(mockPersistentSettings.setQuickSettings).toHaveBeenCalledWith({
        cameraMirrored: false,
        showRecognitionNames: false
      })
    })

    expect(useUIStore.getState().quickSettings).toEqual({
      cameraMirrored: false,
      showRecognitionNames: false
    })

    useUIStore.getState().setQuickSettings((prev) => ({
      ...prev,
      showRecognitionNames: true
    }))
    expect(useUIStore.getState().quickSettings.showRecognitionNames).toBe(true)
  })

  it('setAudioSettings merges partial values correctly', async () => {
    const useUIStore = await loadStore()
    await waitFor(() => expect(useUIStore.getState().isHydrated).toBe(true))

    useUIStore.getState().setAudioSettings({
      recognitionSoundEnabled: false
    })

    expect(useUIStore.getState().audioSettings).toEqual({
      recognitionSoundEnabled: false,
      recognitionSoundUrl: './assets/sounds/Recognition_Success.wav'
    })
  })

  it('does not persist side effects before hydration', async () => {
    const pending = new Promise<never>(() => undefined)
    mockPersistentSettings.getQuickSettings.mockReturnValue(pending)
    mockPersistentSettings.getAudioSettings.mockReturnValue(pending)
    mockPersistentSettings.getUIState.mockReturnValue(pending)
    mockPersistentSettings.getSecuritySettings.mockReturnValue(pending)

    const useUIStore = await loadStore()
    useUIStore.getState().setHasSeenIntro(true)
    useUIStore.getState().setAntiSpoofDetectionInfoDismissed(true)
    useUIStore.getState().setSidebarCollapsed(true)
    useUIStore.getState().setQuickSettings({
      cameraMirrored: false,
      showRecognitionNames: false
    })
    useUIStore.getState().setAudioSettings({
      recognitionSoundEnabled: false
    })

    await Promise.resolve()

    expect(mockPersistentSettings.setUIState).not.toHaveBeenCalled()
    expect(mockPersistentSettings.setQuickSettings).not.toHaveBeenCalled()
    expect(mockPersistentSettings.setAudioSettings).not.toHaveBeenCalled()
  })

  it('persists intro/sidebar/audio/quick settings after hydration', async () => {
    const useUIStore = await loadStore()
    await waitFor(() => expect(useUIStore.getState().isHydrated).toBe(true))

    mockPersistentSettings.setUIState.mockClear()
    mockPersistentSettings.setQuickSettings.mockClear()
    mockPersistentSettings.setAudioSettings.mockClear()

    useUIStore.getState().setHasSeenIntro(true)
    useUIStore.getState().setAntiSpoofDetectionInfoDismissed(true)
    useUIStore.getState().setSidebarCollapsed(true)
    useUIStore.getState().setSidebarWidth(360)
    useUIStore.getState().setQuickSettings({
      cameraMirrored: false,
      showRecognitionNames: false
    })
    useUIStore.getState().setAudioSettings({
      recognitionSoundEnabled: false
    })

    await waitFor(() => {
      expect(mockPersistentSettings.setUIState).toHaveBeenCalledWith({
        hasSeenIntro: true
      })
      expect(mockPersistentSettings.setUIState).toHaveBeenCalledWith({
        antiSpoofDetectionInfoDismissed: true
      })
      expect(mockPersistentSettings.setUIState).toHaveBeenCalledWith({
        sidebarCollapsed: true
      })
      expect(mockPersistentSettings.setUIState).toHaveBeenCalledWith({
        sidebarWidth: 360
      })
      expect(mockPersistentSettings.setQuickSettings).toHaveBeenCalledWith({
        cameraMirrored: false,
        showRecognitionNames: false
      })
      expect(mockPersistentSettings.setAudioSettings).toHaveBeenCalledWith({
        recognitionSoundEnabled: false,
        recognitionSoundUrl: './assets/sounds/Recognition_Success.wav'
      })
    })
  })
})
