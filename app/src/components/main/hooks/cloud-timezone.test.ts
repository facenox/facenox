import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useAttendanceGroups } from './useAttendanceGroups'
import { useAttendanceStore } from '../stores'
import { useGroupStore } from '@/components/group/stores'
import { createAttendanceGroup } from '@/test/fixtures'

const { manager } = vi.hoisted(() => ({
  manager: {
    getSettings: vi.fn(async () => ({ attendance_timezone: 'Australia/Sydney' })),
    getGroups: vi.fn(),
    getGroupMembers: vi.fn(async () => []),
    getRecords: vi.fn(async () => []),
    getGroupStats: vi.fn(async () => ({}))
  }
}))
vi.mock('@/services', () => ({ attendanceManager: manager, backendService: {} }))
vi.mock('@/services/AttendanceManager', () => ({ attendanceManager: manager }))
vi.mock('@/services/PersistentSettingsService', () => ({
  persistentSettings: {
    setUIState: vi.fn(async () => {}),
    getUIState: vi.fn(async () => ({}))
  }
}))

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  manager.getSettings.mockResolvedValue({ attendance_timezone: 'Australia/Sydney' })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
})

async function flushSyncRefresh() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300)
    await Promise.resolve()
    await Promise.resolve()
  })
}

function mountSyncListener() {
  const group = createAttendanceGroup({ id: 'timezone-audit' })
  manager.getGroups.mockResolvedValue([group])
  vi.spyOn(useGroupStore.getState(), 'fetchOverviewData').mockResolvedValue(undefined)
  useGroupStore.setState({ selectedGroup: group, groups: [group], members: [] })
  useAttendanceStore.setState({
    currentGroup: group,
    attendanceGroups: [group],
    attendanceTimezone: 'Asia/Manila',
    groupMembers: [],
    recentAttendance: [],
    isShellReady: false,
    isPanelLoading: false,
    isPanelRefreshing: false,
    isPanelSwitchPending: false,
    panelDataError: null
  })
  let policyChanged!: () => void
  let directoryChanged!: () => void
  vi.mocked(window.electronAPI!.sync.onPolicyChanged).mockImplementation((callback) => {
    policyChanged = callback
    return () => {}
  })
  vi.mocked(window.electronAPI!.sync.onDirectoryChanged).mockImplementation((callback) => {
    directoryChanged = callback
    return () => {}
  })
  const hook = renderHook(useAttendanceGroups)
  return {
    ...hook,
    policyChanged: () => policyChanged(),
    directoryChanged: () => directoryChanged()
  }
}

it('refreshes timezone on policy changes without reloading the directory', async () => {
  const { policyChanged, directoryChanged } = mountSyncListener()
  // A policy update changes settings, but not groups or their members.
  act(() => policyChanged())
  await flushSyncRefresh()
  expect(manager.getSettings).toHaveBeenCalledWith({ forceRefresh: true })
  expect(manager.getGroups).not.toHaveBeenCalled()
  expect(manager.getGroupMembers).not.toHaveBeenCalled()
  expect(useAttendanceStore.getState().attendanceTimezone).toBe('Australia/Sydney')

  act(() => directoryChanged())
  await flushSyncRefresh()
  expect(manager.getGroups).toHaveBeenCalled()
  expect(manager.getGroupMembers).toHaveBeenCalled()
})

it('preserves the displayed timezone if the refresh fails', async () => {
  const { policyChanged } = mountSyncListener()
  manager.getSettings.mockRejectedValueOnce(new Error('Backend offline'))
  act(() => policyChanged())
  await flushSyncRefresh()
  expect(useAttendanceStore.getState().attendanceTimezone).toBe('Asia/Manila')
})

it('ignores older timezone responses and responses after unmount', async () => {
  const { policyChanged, unmount } = mountSyncListener()
  let resolveOld!: (settings: { attendance_timezone: string }) => void
  manager.getSettings.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveOld = resolve
    })
  )

  act(() => policyChanged())
  await flushSyncRefresh()
  expect(manager.getSettings).toHaveBeenCalledTimes(1)

  act(() => policyChanged())
  await flushSyncRefresh()
  expect(useAttendanceStore.getState().attendanceTimezone).toBe('Australia/Sydney')
  await act(async () => {
    resolveOld({ attendance_timezone: 'America/Toronto' })
    await Promise.resolve()
  })
  expect(useAttendanceStore.getState().attendanceTimezone).toBe('Australia/Sydney')

  let resolveLast!: (settings: { attendance_timezone: string }) => void
  manager.getSettings.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveLast = resolve
    })
  )
  act(() => policyChanged())
  await flushSyncRefresh()
  unmount()
  await act(async () => {
    resolveLast({ attendance_timezone: 'Asia/Manila' })
    await Promise.resolve()
  })
  expect(useAttendanceStore.getState().attendanceTimezone).toBe('Australia/Sydney')
})
