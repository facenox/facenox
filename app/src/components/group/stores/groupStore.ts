import { create } from 'zustand'
import { attendanceManager } from '@/services'
import { persistentSettings } from '@/services/PersistentSettingsService'
import { useAttendanceStore } from '@/components/main/stores/attendanceStore'
import { getLocalDateString } from '@/utils'
import type { AttendanceGroup, AttendanceMember, AttendanceStats, AttendanceRecord } from '@/types/recognition'

interface GroupState {
  selectedGroup: AttendanceGroup | null
  groups: AttendanceGroup[]
  members: AttendanceMember[]
  overviewStats: Record<string, AttendanceStats>
  overviewRecords: Record<string, Record<string, AttendanceRecord[]>>

  loading: boolean
  error: string | null
  lastDeletedGroupId: string | null

  setSelectedGroup: (group: AttendanceGroup | null) => void
  setGroups: (groups: AttendanceGroup[]) => void
  setMembers: (members: AttendanceMember[]) => void
  setLoading: (loading: boolean) => void
  setError: (error: string | null) => void

  fetchGroups: () => Promise<void>
  fetchGroupDetails: (groupId: string) => Promise<void>
  fetchOverviewData: (
    groupId: string,
    start: string,
    end: string,
    forceLoading?: boolean,
    options?: { skipIfCached?: boolean }
  ) => Promise<void>
  deleteGroup: (groupId: string) => Promise<void>
  exportData: () => Promise<void>

  reset: () => void
}

const getInitialState = () => {
  const attendanceState = useAttendanceStore.getState()
  return {
    selectedGroup: attendanceState.currentGroup,
    groups: attendanceState.attendanceGroups,
    members: attendanceState.groupMembers,
    overviewStats: {},
    overviewRecords: {},
    loading: false,
    error: null,
    lastDeletedGroupId: null
  }
}

let groupDetailsRequestId = 0
const overviewDataRequests = new Map<string, Promise<void>>()

export const useGroupStore = create<GroupState>((set, get) => ({
  ...getInitialState(),

  setSelectedGroup: (group) => {
    if (get().selectedGroup?.id !== group?.id) {
      groupDetailsRequestId += 1
      set({ selectedGroup: group, members: [], loading: false, error: null })
    } else {
      set({ selectedGroup: group })
    }
    if (group) {
      persistentSettings.setUIState({ selectedGroupId: group.id }).catch(console.error)
    } else {
      persistentSettings.setUIState({ selectedGroupId: null }).catch(console.error)
      set({ members: [] })
    }
  },

  setGroups: (groups) => set({ groups }),
  setMembers: (members) => set({ members }),
  setLoading: (loading) => set({ loading }),
  setError: (error) => set({ error }),

  fetchGroups: async () => {
    set({ loading: true, error: null })
    try {
      const allGroups = await attendanceManager.getGroups()
      set({ groups: allGroups })

      if (allGroups.length === 0) {
        set({ selectedGroup: null, members: [] })
        return
      }

      const currentSelected = get().selectedGroup
      if (currentSelected) {
        const stillExists = allGroups.find((group) => group.id === currentSelected.id)
        if (stillExists) {
          set({ selectedGroup: stillExists })
        } else {
          set({ selectedGroup: null, members: [] })
        }
      }
    } catch (err) {
      console.error('[GroupStore] Error in fetchGroups:', err)
      set({
        error: err instanceof Error ? err.message : 'Failed to load groups'
      })
    } finally {
      set({ loading: false })
    }
  },

  fetchGroupDetails: async (groupId: string) => {
    if (get().selectedGroup?.id !== groupId) return

    const requestId = ++groupDetailsRequestId
    const isCurrentRequest = () => requestId === groupDetailsRequestId && get().selectedGroup?.id === groupId
    set({ loading: true, error: null })
    try {
      const groupMembers = await attendanceManager.getGroupMembers(groupId)
      if (isCurrentRequest()) set({ members: groupMembers })
    } catch (err) {
      if (isCurrentRequest()) {
        set({ error: err instanceof Error ? err.message : 'Failed to load group data' })
      }
    } finally {
      if (isCurrentRequest()) set({ loading: false })
    }
  },

  fetchOverviewData: async (groupId: string, start: string, end: string, forceLoading = false, options) => {
    const cacheKey = `${start}_${end}`
    const requestKey = `${groupId}:${cacheKey}`
    const pendingRequest = overviewDataRequests.get(requestKey)
    if (pendingRequest) return pendingRequest

    const hasCachedStats = !!get().overviewStats[groupId]
    const hasCachedRecords = !!get().overviewRecords[groupId]?.[cacheKey]
    if (options?.skipIfCached && hasCachedStats && hasCachedRecords) return
    if (forceLoading || !hasCachedStats || !hasCachedRecords) {
      set({ loading: true, error: null })
    }

    const request = (async () => {
      try {
        const [groupStats, records] = await Promise.all([
          attendanceManager.getGroupStats(groupId, new Date()),
          attendanceManager.getRecords({
            group_id: groupId,
            start_date: start,
            end_date: end,
            limit: 100
          })
        ])

        set((state) => ({
          overviewStats: {
            ...state.overviewStats,
            [groupId]: groupStats
          },
          overviewRecords: {
            ...state.overviewRecords,
            [groupId]: {
              ...(state.overviewRecords[groupId] || {}),
              [cacheKey]: records
            }
          }
        }))
      } catch (err) {
        console.error('[GroupStore] Error in fetchOverviewData:', err)
        set({
          error: err instanceof Error ? err.message : 'Failed to load overview data'
        })
      } finally {
        set({ loading: false })
      }
    })()

    overviewDataRequests.set(requestKey, request)
    try {
      await request
    } finally {
      if (overviewDataRequests.get(requestKey) === request) {
        overviewDataRequests.delete(requestKey)
      }
    }
  },

  deleteGroup: async (groupId: string) => {
    set({ loading: true, lastDeletedGroupId: groupId })
    try {
      await attendanceManager.deleteGroup(groupId)
      const currentSelected = get().selectedGroup

      if (currentSelected?.id === groupId) {
        window.dispatchEvent(
          new CustomEvent('selectGroup', {
            detail: { group: null }
          })
        )
        set({ selectedGroup: null, members: [] })
      }
      await get().fetchGroups()
      set({ lastDeletedGroupId: null })
    } catch (err) {
      console.error('[GroupStore] Error in deleteGroup:', err)
      set({
        error: err instanceof Error ? err.message : 'Failed to delete group',
        lastDeletedGroupId: null
      })
    } finally {
      set({ loading: false })
    }
  },

  exportData: async () => {
    set({ loading: true, error: null })
    try {
      const data = await attendanceManager.exportData()
      const blob = new Blob([data], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `attendance-data-${getLocalDateString()}.json`
      document.body.appendChild(anchor)
      anchor.click()
      document.body.removeChild(anchor)
      URL.revokeObjectURL(url)
    } catch (err) {
      set({
        error: err instanceof Error ? err.message : 'Failed to export data'
      })
    } finally {
      set({ loading: false })
    }
  },

  reset: () => {
    groupDetailsRequestId += 1
    set(getInitialState())
  }
}))
