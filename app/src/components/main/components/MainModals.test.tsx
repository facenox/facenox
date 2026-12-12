import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { MainModals } from './MainModals'
import { attendanceManager } from '@/services'
import { useAttendanceStore, useUIStore } from '@/components/main/stores'
import { createAttendanceGroup } from '@/test/fixtures'
import type { AttendanceGroup } from '@/types/recognition'

vi.mock('@/services', () => ({ attendanceManager: { updateSettings: vi.fn() } }))
vi.mock('@/components/common', () => ({ PinPromptModal: () => null }))
vi.mock('./DeleteConfirmationModal', () => ({ DeleteConfirmationModal: () => null }))
vi.mock('@/components/group/modals/CreateGroup', () => ({
  CreateGroup: ({ isOpen, onSuccess }: { isOpen: boolean; onSuccess: (group: AttendanceGroup) => void }) =>
    isOpen ? <button onClick={() => onSuccess(createAttendanceGroup({ id: 'B' }))}>Create test group</button> : null
}))
vi.mock('@/components/settings', () => ({
  Settings: ({
    onGroupSelect,
    onAttendanceSettingsChange
  }: {
    onGroupSelect: (group: AttendanceGroup) => void
    onAttendanceSettingsChange?: (settings: { dataRetentionDays: number }) => void | Promise<void>
  }) => (
    <>
      <button onClick={() => onGroupSelect(createAttendanceGroup({ id: 'B' }))}>Select test group</button>
      <button onClick={() => onGroupSelect(createAttendanceGroup({ id: 'all' }))}>Select all groups</button>
      <button
        onClick={() => {
          void Promise.resolve(onAttendanceSettingsChange?.({ dataRetentionDays: 90 })).catch(() => {})
        }}>
        Save retention setting
      </button>
    </>
  )
}))
vi.mock('@/services/PersistentSettingsService', () => ({
  persistentSettings: {
    getQuickSettings: vi.fn(async () => ({})),
    getAudioSettings: vi.fn(async () => ({})),
    getUIState: vi.fn(async () => ({})),
    getSecuritySettings: vi.fn(async () => ({})),
    setUIState: vi.fn(async () => {})
  }
}))

beforeEach(() => {
  const group = createAttendanceGroup({ id: 'A' })
  useAttendanceStore.setState({
    currentGroup: group,
    attendanceGroups: [group],
    showDeleteConfirmation: false,
    dataRetentionDays: 0
  })
  useUIStore.setState({ showSettings: false })
})

it.each(['create', 'select', 'all'])("loads authoritative panel data after a modal's %s group action", (mode) => {
  useAttendanceStore.setState({ showGroupManagement: mode === 'create' })
  useUIStore.setState({ showSettings: mode !== 'create' })
  const reload = vi.fn(async () => {})
  render(
    <MainModals
      confirmDeleteGroup={() => {}}
      cancelDeleteGroup={() => {}}
      loadAttendanceDataRef={{ current: reload }}
    />
  )
  fireEvent.click(
    screen.getByRole('button', {
      name:
        mode === 'create' ? 'Create test group'
        : mode === 'all' ? 'Select all groups'
        : 'Select test group'
    })
  )
  expect(useAttendanceStore.getState().currentGroup?.id).toBe(mode === 'all' ? 'all' : 'B')
  expect(useAttendanceStore.getState().attendanceGroups.some((group) => group.id === 'all')).toBe(false)
  expect(reload).toHaveBeenCalledTimes(1)
})

it('keeps the previous retention value when persistence fails', async () => {
  useAttendanceStore.setState({ dataRetentionDays: 30 })
  useUIStore.setState({ showSettings: true })
  vi.mocked(attendanceManager.updateSettings).mockRejectedValueOnce(new Error('Storage unavailable'))
  render(
    <MainModals
      confirmDeleteGroup={() => {}}
      cancelDeleteGroup={() => {}}
      loadAttendanceDataRef={{ current: vi.fn(async () => {}) }}
    />
  )

  fireEvent.click(screen.getByRole('button', { name: 'Save retention setting' }))

  await waitFor(() => {
    expect(attendanceManager.updateSettings).toHaveBeenCalledWith({ data_retention_days: 90 })
  })
  expect(useAttendanceStore.getState().dataRetentionDays).toBe(30)
})
