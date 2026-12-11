import { useRef, useCallback, useEffect } from 'react'
import { attendanceManager, backendService } from '@/services'
import { persistentSettings } from '@/services/PersistentSettingsService'
import type { AttendanceGroup, AttendanceMember, AttendanceRecord } from '@/types/recognition'
import { useAttendanceStore, useUIStore } from '@/components/main/stores'
import { useGroupStore } from '@/components/group/stores'
import { getAttendanceDateString } from '@/utils/attendanceTime'

const PANEL_SWITCH_SKELETON_DELAY_MS = 120
const MODAL_EXIT_DURATION_MS = 260
let panelDataRequestId = 0
const PANEL_DATA_ERROR = 'Unable to load attendance data. Try again.'

interface PanelDataCacheEntry {
  members: AttendanceMember[]
  records: AttendanceRecord[]
}

export const ALL_GROUPS_ID = 'all'

export const createAllGroupsVirtualGroup = (totalGroupsCount: number): AttendanceGroup => ({
  id: ALL_GROUPS_ID,
  name: `All Groups (${totalGroupsCount})`,
  created_at: new Date(),
  is_active: true,
  settings: {
    late_threshold_minutes: 15,
    late_threshold_enabled: false,
    class_start_time: '08:00',
    track_checkout: false
  }
})

const resolveSelectedGroup = (
  groups: AttendanceGroup[],
  selectedGroupId: string | null | undefined
): AttendanceGroup | null => {
  if (groups.length === 0) return null
  if (selectedGroupId === ALL_GROUPS_ID) {
    return createAllGroupsVirtualGroup(groups.length)
  }
  if (selectedGroupId) {
    const match = groups.find((group) => group.id === selectedGroupId)
    if (match) return match
  }
  return groups[0]
}

export async function bootstrapShellData(): Promise<void> {
  const [settings, groups, uiState, faceStats, attendanceStats, timeHealth] = await Promise.all([
    attendanceManager.getSettings(),
    attendanceManager.getGroups({ throwOnError: true }),
    persistentSettings.getUIState(),
    backendService.getDatabaseStats().catch(() => ({ total_persons: 0 })),
    attendanceManager.getAttendanceStats().catch(() => ({ total_members: 0 })),
    attendanceManager.getTimeHealth().catch(() => null)
  ])

  const resolvedGroup = resolveSelectedGroup(groups, uiState.selectedGroupId)

  useAttendanceStore.setState({
    attendanceCooldownSeconds: settings.attendance_cooldown_seconds ?? 300,
    attendanceTimezone: settings.attendance_timezone ?? null,
    enableSpoofDetection: Boolean(settings.enable_liveness_detection || settings.cloud_force_liveness),
    maxRecognitionFacesPerFrame: settings.max_recognition_faces_per_frame ?? 6,
    dataRetentionDays: settings.data_retention_days ?? 0,
    attendanceGroups: groups,
    groupMembers: [],
    recentAttendance: [],
    isPanelLoading: Boolean(resolvedGroup),
    isPanelRefreshing: false,
    isPanelSwitchPending: false,
    panelDataError: null,
    systemStats: {
      totalPersons: faceStats.total_persons,
      totalMembers: attendanceStats.total_members,
      lastUpdated: new Date().toISOString()
    },
    timeHealth
  })

  // Synchronize with group management store to ensure "instant" feel when opening settings
  useGroupStore.setState({
    groups,
    selectedGroup: resolvedGroup
  })

  useAttendanceStore.getState().setCurrentGroup(resolvedGroup)

  // Pre-warm active group overview stats and records in the background so settings modal opens with zero layout pop-in
  const warmGroup = resolvedGroup && resolvedGroup.id !== ALL_GROUPS_ID ? resolvedGroup : groups[0]
  if (warmGroup?.id) {
    const today = getAttendanceDateString(new Date(), settings.attendance_timezone)
    useGroupStore
      .getState()
      .fetchOverviewData(warmGroup.id, today, today)
      .catch(() => {})
  }
}

async function loadSelectedGroupData(
  groupId: string,
  options: {
    preserveExisting?: boolean
    delaySkeleton?: boolean
    skipCachedOverview?: boolean
    onResolvedData?: (members: AttendanceMember[], records: AttendanceRecord[]) => void
  } = {}
): Promise<void> {
  const requestId = ++panelDataRequestId
  const isCurrentRequest = () =>
    requestId === panelDataRequestId && useAttendanceStore.getState().currentGroup?.id === groupId
  const preserveExisting = options.preserveExisting ?? false
  const delaySkeleton = options.delaySkeleton ?? false
  const onResolvedData = options.onResolvedData
  let skeletonDelayTimer: ReturnType<typeof setTimeout> | null = null

  if (preserveExisting) {
    useAttendanceStore.setState({
      isPanelLoading: false,
      isPanelRefreshing: true,
      isPanelSwitchPending: false,
      panelDataError: null
    })
  } else if (delaySkeleton) {
    useAttendanceStore.setState({
      isPanelLoading: false,
      isPanelRefreshing: false,
      isPanelSwitchPending: true,
      panelDataError: null
    })

    skeletonDelayTimer = setTimeout(() => {
      if (!isCurrentRequest()) return

      useAttendanceStore.setState({
        isPanelLoading: true,
        isPanelRefreshing: false,
        isPanelSwitchPending: false,
        groupMembers: [],
        recentAttendance: []
      })
    }, PANEL_SWITCH_SKELETON_DELAY_MS)
  } else {
    useAttendanceStore.setState({
      isPanelLoading: true,
      isPanelRefreshing: false,
      isPanelSwitchPending: false,
      panelDataError: null,
      groupMembers: [],
      recentAttendance: []
    })
  }

  try {
    const [members, records] = await Promise.all([
      groupId === ALL_GROUPS_ID ?
        attendanceManager.getMembers({ throwOnError: true })
      : attendanceManager.getGroupMembers(groupId, { throwOnError: true }),
      attendanceManager.getRecords(
        { group_id: groupId === ALL_GROUPS_ID ? undefined : groupId, limit: 100 },
        { throwOnError: true }
      )
    ])

    if (skeletonDelayTimer) clearTimeout(skeletonDelayTimer)
    if (!isCurrentRequest()) return

    if (useGroupStore.getState().selectedGroup?.id === groupId) {
      useGroupStore.setState({ members })
    }

    if (groupId !== ALL_GROUPS_ID) {
      const today = getAttendanceDateString(new Date(), useAttendanceStore.getState().attendanceTimezone)
      useGroupStore
        .getState()
        .fetchOverviewData(groupId, today, today, false, { skipIfCached: options.skipCachedOverview })
        .catch(() => {})
    }

    onResolvedData?.(members, records)

    useAttendanceStore.setState({
      groupMembers: members,
      recentAttendance: records,
      isPanelLoading: false,
      isPanelRefreshing: false,
      isPanelSwitchPending: false,
      panelDataError: null
    })
  } catch (error) {
    if (skeletonDelayTimer) {
      clearTimeout(skeletonDelayTimer)
    }

    if (isCurrentRequest()) {
      useAttendanceStore.setState({
        isPanelLoading: false,
        isPanelRefreshing: false,
        isPanelSwitchPending: false,
        panelDataError: PANEL_DATA_ERROR
      })
    }
    throw error
  }
}

export function useAttendanceGroups(
  options: {
    authorizeGroupChange?: (onAuthorized: () => void) => boolean
  } = {}
) {
  const { authorizeGroupChange } = options
  const {
    currentGroup,
    setCurrentGroup,
    attendanceGroups,
    setAttendanceGroups,
    groupMembers,
    recentAttendance,
    showGroupManagement,
    setShowGroupManagement,
    showDeleteConfirmation,
    setShowDeleteConfirmation,
    groupToDelete,
    setGroupToDelete,
    newGroupName,
    setNewGroupName,
    isShellReady
  } = useAttendanceStore()
  const { setError } = useUIStore()

  const currentGroupRef = useRef<AttendanceGroup | null>(null)
  const hasInitializedPanelDataRef = useRef(false)
  const memberCacheRef = useRef<Map<string, AttendanceMember | null>>(new Map())
  const panelDataCacheRef = useRef<Map<string, PanelDataCacheEntry>>(new Map())
  const refreshRequestRef = useRef(0)
  const settingsRefreshRequestRef = useRef(0)
  const loadAttendanceDataRef = useRef<() => Promise<void>>(async () => {})

  useEffect(() => {
    currentGroupRef.current = currentGroup
  }, [currentGroup])

  const setCurrentGroupWithCache = useCallback(
    (group: AttendanceGroup | null) => {
      setCurrentGroup(group)
      currentGroupRef.current = group
      memberCacheRef.current = new Map()
    },
    [setCurrentGroup]
  )

  const cachePanelData = useCallback((groupId: string, members: AttendanceMember[], records: AttendanceRecord[]) => {
    panelDataCacheRef.current.set(groupId, { members, records })
    if (currentGroupRef.current?.id === groupId) {
      memberCacheRef.current = new Map(members.map((member) => [member.person_id, member]))
    }
  }, [])

  const applyCachedPanelData = useCallback((groupId: string): boolean => {
    const cachedData = panelDataCacheRef.current.get(groupId)
    if (!cachedData) return false

    useAttendanceStore.setState({
      groupMembers: cachedData.members,
      recentAttendance: cachedData.records,
      isPanelLoading: false,
      isPanelRefreshing: true,
      isPanelSwitchPending: false,
      panelDataError: null
    })

    return true
  }, [])

  const refreshAttendanceData = useCallback(async () => {
    const requestId = ++refreshRequestRef.current
    const refreshGroupId = useAttendanceStore.getState().currentGroup?.id
    let panelRequestStarted = false
    useAttendanceStore.setState({ isPanelRefreshing: true })
    try {
      const currentGroupValue =
        useAttendanceStore.getState().currentGroup ?? useGroupStore.getState().selectedGroup ?? currentGroupRef.current
      const groups = await attendanceManager.getGroups({ throwOnError: true })
      if (requestId !== refreshRequestRef.current) return

      const latestGroup =
        useAttendanceStore.getState().currentGroup ?? useGroupStore.getState().selectedGroup ?? currentGroupRef.current
      if (latestGroup?.id !== currentGroupValue?.id) return
      setAttendanceGroups(groups)

      let resolvedGroup: AttendanceGroup | null = null
      if (currentGroupValue?.id === ALL_GROUPS_ID && groups.length > 0) {
        resolvedGroup = createAllGroupsVirtualGroup(groups.length)
      } else if (currentGroupValue) {
        resolvedGroup = groups.find((group) => group.id === currentGroupValue.id) ?? null
      }
      if (!resolvedGroup && groups.length > 0) {
        resolvedGroup = groups[0]
      }

      if (!resolvedGroup) {
        panelDataCacheRef.current.clear()
        setCurrentGroupWithCache(null)
        useAttendanceStore.setState({
          groupMembers: [],
          recentAttendance: [],
          isPanelLoading: false,
          isPanelRefreshing: false,
          isPanelSwitchPending: false,
          panelDataError: null
        })
        return
      }

      // Keep the current group's last confirmed snapshot across a failed refresh.
      const cachedData = panelDataCacheRef.current.get(resolvedGroup.id)
      panelDataCacheRef.current.clear()
      if (cachedData) panelDataCacheRef.current.set(resolvedGroup.id, cachedData)
      let usedCachedData = false
      if (currentGroupValue?.id !== resolvedGroup.id) {
        setCurrentGroupWithCache(resolvedGroup)
        usedCachedData = applyCachedPanelData(resolvedGroup.id)
      } else {
        useAttendanceStore.setState({ currentGroup: resolvedGroup })
        currentGroupRef.current = resolvedGroup
      }

      const shouldPreserveExisting =
        (usedCachedData || (currentGroupValue?.id === resolvedGroup.id && Boolean(cachedData))) &&
        !useAttendanceStore.getState().isPanelLoading

      panelRequestStarted = true
      await loadSelectedGroupData(resolvedGroup.id, {
        preserveExisting: shouldPreserveExisting,
        onResolvedData: (members, records) => cachePanelData(resolvedGroup.id, members, records)
      })
    } catch (error) {
      console.error('Failed to refresh attendance data:', error)
      // Panel loads own their errors and already reject stale responses by request ID.
      if (
        !panelRequestStarted &&
        requestId === refreshRequestRef.current &&
        useAttendanceStore.getState().currentGroup?.id === refreshGroupId
      ) {
        useAttendanceStore.setState({
          isPanelLoading: false,
          isPanelRefreshing: false,
          isPanelSwitchPending: false,
          panelDataError: PANEL_DATA_ERROR
        })
      }
    }
  }, [applyCachedPanelData, cachePanelData, setAttendanceGroups, setCurrentGroupWithCache])

  useEffect(() => {
    loadAttendanceDataRef.current = refreshAttendanceData
  }, [refreshAttendanceData])

  const handleSelectGroup = useCallback(
    async (group: AttendanceGroup) => {
      const selectGroup = async () => {
        refreshRequestRef.current += 1
        setCurrentGroupWithCache(group)

        try {
          const usedCachedData = applyCachedPanelData(group.id)

          await loadSelectedGroupData(group.id, {
            preserveExisting: usedCachedData,
            delaySkeleton: !usedCachedData,
            onResolvedData: (members, records) => cachePanelData(group.id, members, records)
          })
        } catch (error) {
          console.error('Failed to load data for selected group:', error)
        }
      }

      if (
        currentGroupRef.current?.id !== group.id &&
        authorizeGroupChange &&
        !authorizeGroupChange(() => {
          void selectGroup()
        })
      ) {
        return
      }

      await selectGroup()
    },
    [applyCachedPanelData, authorizeGroupChange, cachePanelData, setCurrentGroupWithCache]
  )

  const handleCreateGroup = useCallback(async () => {
    if (!newGroupName.trim()) return

    try {
      const group = await attendanceManager.createGroup(newGroupName.trim())
      setNewGroupName('')
      setShowGroupManagement(false)

      const groups = await attendanceManager.getGroups({ throwOnError: true }).catch((error) => {
        console.error('Failed to refresh groups after creation:', error)
        return [...useAttendanceStore.getState().attendanceGroups.filter((g) => g.id !== group.id), group]
      })
      setAttendanceGroups(groups)

      if (group) {
        await handleSelectGroup(group)
      }
    } catch (error) {
      console.error('Failed to create group:', error)
      setError('Failed to create group')
    }
  }, [newGroupName, handleSelectGroup, setAttendanceGroups, setError, setNewGroupName, setShowGroupManagement])

  const handleDeleteGroup = useCallback(
    (group: AttendanceGroup) => {
      setGroupToDelete(group)
      setShowDeleteConfirmation(true)
    },
    [setGroupToDelete, setShowDeleteConfirmation]
  )

  const confirmDeleteGroup = useCallback(async () => {
    if (!groupToDelete) return

    try {
      const success = await attendanceManager.deleteGroup(groupToDelete.id)
      if (!success) {
        throw new Error('Failed to delete group')
      }

      panelDataCacheRef.current.delete(groupToDelete.id)

      if (currentGroup?.id === groupToDelete.id) {
        setCurrentGroupWithCache(null)
      }

      await refreshAttendanceData()
    } catch (error) {
      console.error('Failed to delete group:', error)
      setError('Failed to delete group')
    } finally {
      setShowDeleteConfirmation(false)
      setTimeout(() => {
        setGroupToDelete(null)
      }, MODAL_EXIT_DURATION_MS)
    }
  }, [
    groupToDelete,
    currentGroup,
    refreshAttendanceData,
    setCurrentGroupWithCache,
    setError,
    setGroupToDelete,
    setShowDeleteConfirmation
  ])

  const cancelDeleteGroup = useCallback(() => {
    setShowDeleteConfirmation(false)
    setTimeout(() => {
      setGroupToDelete(null)
    }, MODAL_EXIT_DURATION_MS)
  }, [setGroupToDelete, setShowDeleteConfirmation])

  useEffect(() => {
    const handleSelectGroupEvent = (event: Event) => {
      const customEvent = event as CustomEvent<{
        group: AttendanceGroup | null
      }>
      const { group } = customEvent.detail

      if (group === null) {
        const clearGroup = () => {
          refreshRequestRef.current += 1
          setCurrentGroupWithCache(null)
          useAttendanceStore.setState({
            groupMembers: [],
            recentAttendance: [],
            isPanelLoading: false,
            isPanelRefreshing: false,
            isPanelSwitchPending: false,
            panelDataError: null
          })

          attendanceManager
            .getGroups({ throwOnError: true })
            .then((groups) => {
              setAttendanceGroups(groups)
            })
            .catch((error) => {
              console.error('[useAttendanceGroups] Error refreshing groups:', error)
              if (!useAttendanceStore.getState().currentGroup) {
                useAttendanceStore.setState({ panelDataError: PANEL_DATA_ERROR })
              }
            })
        }

        if (currentGroupRef.current && authorizeGroupChange && !authorizeGroupChange(clearGroup)) {
          return
        }

        clearGroup()
        return
      }

      handleSelectGroup(group).catch(console.error)
    }

    window.addEventListener('selectGroup', handleSelectGroupEvent as EventListener)
    return () => {
      window.removeEventListener('selectGroup', handleSelectGroupEvent as EventListener)
    }
  }, [authorizeGroupChange, handleSelectGroup, setAttendanceGroups, setCurrentGroupWithCache])

  useEffect(() => {
    if (!isShellReady || hasInitializedPanelDataRef.current) return

    hasInitializedPanelDataRef.current = true

    if (!currentGroup?.id) {
      useAttendanceStore.setState({
        groupMembers: [],
        recentAttendance: [],
        isPanelLoading: false,
        isPanelRefreshing: false,
        isPanelSwitchPending: false,
        panelDataError: null
      })
      return
    }

    loadSelectedGroupData(currentGroup.id, {
      skipCachedOverview: true,
      onResolvedData: (members, records) => cachePanelData(currentGroup.id, members, records)
    }).catch((error) => {
      console.error('Failed to load initial group data:', error)
    })
  }, [cachePanelData, isShellReady, currentGroup?.id])

  useEffect(() => {
    const sync = window.electronAPI?.sync
    if (!sync?.onPolicyChanged && !sync?.onDirectoryChanged) return
    let active = true
    let settingsRefreshTimer: ReturnType<typeof setTimeout> | null = null
    let directoryRefreshTimer: ReturnType<typeof setTimeout> | null = null

    const refreshSettings = async () => {
      const requestId = ++settingsRefreshRequestRef.current
      try {
        const settings = await attendanceManager.getSettings({ forceRefresh: true })
        if (!active || requestId !== settingsRefreshRequestRef.current) return
        useAttendanceStore.setState({
          attendanceTimezone: settings.attendance_timezone ?? null,
          enableSpoofDetection: Boolean(settings.enable_liveness_detection || settings.cloud_force_liveness)
        })
      } catch (error) {
        console.error('Failed to refresh attendance settings:', error)
      }
    }

    const cleanupPolicy = sync.onPolicyChanged?.(() => {
      if (settingsRefreshTimer !== null) clearTimeout(settingsRefreshTimer)
      settingsRefreshTimer = setTimeout(() => {
        settingsRefreshTimer = null
        void refreshSettings()
      }, 300)
    })
    const cleanupDirectory = sync.onDirectoryChanged?.(() => {
      if (directoryRefreshTimer !== null) clearTimeout(directoryRefreshTimer)
      directoryRefreshTimer = setTimeout(() => {
        directoryRefreshTimer = null
        void refreshAttendanceData()
      }, 300)
    })

    return () => {
      active = false
      if (settingsRefreshTimer !== null) clearTimeout(settingsRefreshTimer)
      if (directoryRefreshTimer !== null) clearTimeout(directoryRefreshTimer)
      cleanupPolicy?.()
      cleanupDirectory?.()
    }
  }, [refreshAttendanceData])

  return {
    currentGroup,
    setCurrentGroup: setCurrentGroupWithCache,
    currentGroupRef,
    memberCacheRef,
    attendanceGroups,
    setAttendanceGroups,
    groupMembers,
    recentAttendance,
    showGroupManagement,
    setShowGroupManagement,
    showDeleteConfirmation,
    setShowDeleteConfirmation,
    groupToDelete,
    setGroupToDelete,
    newGroupName,
    setNewGroupName,
    loadAttendanceData: refreshAttendanceData,
    loadAttendanceDataRef,
    handleSelectGroup,
    handleCreateGroup,
    handleDeleteGroup,
    confirmDeleteGroup,
    cancelDeleteGroup
  }
}
