import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { backendService, attendanceManager } from '@/services'
import { notifyDataChanged } from '@/utils/syncNotifier'
import { hasSavedCloudPairing, useCloudSyncConfig } from '@/services/cloudSyncState'
import { useDialog } from '@/components/shared'
import { useGroupStore, useGroupUIStore } from '@/components/group/stores'
import { useUIStore, useAttendanceStore } from '@/components/main/stores'
import type { GroupSection } from '@/components/group'
import type { QuickSettings, AttendanceSettings, AudioSettings } from '@/components/settings/types'
import type { AttendanceGroup, AttendanceMember } from '@/types/recognition'

interface UseSettingsProps {
  initialGroupSection?: GroupSection
  initialSection?: string
  initialGroups: AttendanceGroup[]
  currentGroup: AttendanceGroup | null
  currentGroupMembers: AttendanceMember[]
  onQuickSettingsChange: (settings: QuickSettings) => void
  onAudioSettingsChange: (settings: Partial<AudioSettings>) => void
  onAttendanceSettingsChange: (settings: Partial<AttendanceSettings>) => void
  onGroupSelect?: (group: AttendanceGroup) => void
  onGroupsChanged?: () => void
  quickSettings: QuickSettings
  attendanceSettings?: AttendanceSettings
}

/**
 * Custom React hook to orchestrate preferences, state synchronizations,
 * anti-spoofing modal triggers, audit logs, and group selections.
 * Decouples raw setting layouts from the global state coordinate system.
 */
export const useSettings = ({
  initialGroupSection,
  initialSection,
  initialGroups,
  currentGroup,
  currentGroupMembers,
  onQuickSettingsChange,
  onAudioSettingsChange,
  onAttendanceSettingsChange,
  onGroupSelect,
  onGroupsChanged,
  quickSettings,
  attendanceSettings
}: UseSettingsProps) => {
  const dialog = useDialog()
  const uiStore = useUIStore()

  const validInitialGroup = useMemo(() => {
    if (currentGroup && currentGroup.id !== 'all') {
      return currentGroup
    }
    return initialGroups.find((g) => g.id !== 'all') ?? null
  }, [currentGroup, initialGroups])

  const lastSection = uiStore.lastSettingsSection
  const availableLastSection = lastSection === 'group' && !validInitialGroup ? 'attendance' : lastSection
  const [activeSection, setActiveSectionState] = useState<string>(
    initialSection || (initialGroupSection ? 'group' : availableLastSection) || 'attendance'
  )
  const [groupInitialSection, setGroupInitialSectionState] = useState<GroupSection | undefined>(
    initialGroupSection || uiStore.lastGroupInitialSection || 'overview'
  )

  const setActiveSection = useCallback((section: string) => {
    setActiveSectionState(section)
    useUIStore.getState().setLastSettingsSection(section)
  }, [])

  const setGroupInitialSection = useCallback((section: GroupSection) => {
    setGroupInitialSectionState(section)
    useUIStore.getState().setLastGroupInitialSection(section)
  }, [])

  // Reset settings tabs to default when active group changes to avoid editing settings/members of the wrong group
  useEffect(() => {
    if (currentGroup?.id) {
      const store = useUIStore.getState()

      // Only reset active sections if switching to a completely different group context during this session!
      if (store.lastGroupId && store.lastGroupId !== currentGroup.id) {
        store.setLastSettingsSection('group')
        store.setLastGroupInitialSection('overview')
        setActiveSectionState('group')
        setGroupInitialSectionState('overview')
      }

      // Keep track of the active group ID to distinguish real group switches from component remounts
      store.setLastGroupId(currentGroup.id)
    }
  }, [currentGroup?.id])

  const systemData = useAttendanceStore((state) => state.systemStats)
  const timeHealth = useAttendanceStore((state) => state.timeHealth)
  const attendanceTimezone = useAttendanceStore((state) => state.attendanceTimezone)
  const [isTimeHealthLoading, setIsTimeHealthLoading] = useState(false)
  const timeHealthRequest = useRef(0)
  const timeHealthMounted = useRef(true)
  const onlineTimeRequest = useRef<number | null>(null)
  useEffect(() => {
    timeHealthMounted.current = true
    return () => {
      timeHealthMounted.current = false
      timeHealthRequest.current += 1
      onlineTimeRequest.current = null
    }
  }, [])
  const [timeHealthError, setTimeHealthError] = useState<string | null>(null)

  const timeHealthState = useMemo(
    () => ({
      timeHealth,
      loading: isTimeHealthLoading,
      error: timeHealthError
    }),
    [timeHealth, isTimeHealthLoading, timeHealthError]
  )

  const [isLoading, setIsLoading] = useState(false)
  const { config: cloudConfig, status: cloudStatus, error: cloudError } = useCloudSyncConfig()
  const forceLiveness = Boolean(cloudConfig?.forceLiveness)
  const hasCachedPolicy = hasSavedCloudPairing(cloudConfig) && Boolean(cloudConfig?.credentialError)
  const cloudPolicyReady = (cloudStatus === 'ready' || hasCachedPolicy) && cloudConfig?.policyReady !== false
  const cloudPolicyError =
    cloudError ||
    (cloudConfig?.policyReady === false ? "Open Cloud sync to load this device's organization policy." : null)
  const policyOverrides = cloudConfig?.policyOverrides ?? {}
  const [triggerCreateGroup, setTriggerCreateGroup] = useState(0)
  const [deselectMemberTrigger, setDeselectMemberTrigger] = useState(0)
  const [hasSelectedMember, setHasSelectedMember] = useState(false)
  const [reportsExportHandlers, setReportsExportHandlers] = useState<{
    exportCSV: () => void
    exportAllGroupsCSV?: () => void
  } | null>(null)
  const [addMemberHandler, setAddMemberHandler] = useState<(() => void) | null>(null)

  const enrollmentSource = useGroupUIStore((state) => state.lastEnrollmentSource)
  const enrollmentMode = useGroupUIStore((state) => state.lastEnrollmentMode)
  const setEnrollmentState = useGroupUIStore((state) => state.setEnrollmentState)

  const toggleQuickSetting = (key: keyof QuickSettings) => {
    const currentVal =
      key === 'showTrackingBoxes' || key === 'showDetectionPanel' ?
        quickSettings[key] !== false
      : Boolean(quickSettings[key])
    const newSettings = { ...quickSettings, [key]: !currentVal }
    onQuickSettingsChange(newSettings)
  }

  const updateAudioSetting = (updates: Partial<AudioSettings>) => {
    onAudioSettingsChange(updates)
  }

  const updateAttendanceSetting = async (updates: Partial<AttendanceSettings>) => {
    await onAttendanceSettingsChange(updates)
    if (updates.attendanceTimezone) await refreshTimeHealth(false)
  }

  const loadSystemData = useCallback(async () => {
    try {
      useAttendanceStore.getState().setStatsLoading(true)
      const [faceStats, attendanceStats] = await Promise.all([
        backendService.getDatabaseStats(),
        attendanceManager.getAttendanceStats()
      ])
      useAttendanceStore.getState().setSystemStats({
        totalPersons: faceStats.total_persons,
        totalMembers: attendanceStats.total_members,
        lastUpdated: new Date().toISOString()
      })
    } catch (error) {
      console.error('Failed to load system data:', error)
    } finally {
      useAttendanceStore.getState().setStatsLoading(false)
    }
  }, [])

  const refreshTimeHealth = useCallback(async (online: boolean) => {
    if (!timeHealthMounted.current || (!online && onlineTimeRequest.current !== null)) return
    const request = ++timeHealthRequest.current
    if (online) onlineTimeRequest.current = request
    try {
      setTimeHealthError(null)
      setIsTimeHealthLoading(online || !useAttendanceStore.getState().timeHealth)
      const timeHealthData = await attendanceManager.getTimeHealth(online)
      if (request !== timeHealthRequest.current) return
      useAttendanceStore.getState().setTimeHealth(timeHealthData)
    } catch (error) {
      if (request !== timeHealthRequest.current) return
      console.error('Failed to refresh system time:', error)
      setTimeHealthError('Clock check failed. Check your connection and try again.')
    } finally {
      if (request === timeHealthRequest.current) setIsTimeHealthLoading(false)
      if (onlineTimeRequest.current === request) onlineTimeRequest.current = null
    }
  }, [])

  const verifyTimeOnline = useCallback(() => refreshTimeHealth(true), [refreshTimeHealth])

  useEffect(() => {
    if (activeSection !== 'attendance') return
    void refreshTimeHealth(false)
    const interval = setInterval(() => void refreshTimeHealth(false), 10_000)
    let syncRefreshTimer: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = window.electronAPI?.sync?.onDataChanged?.(() => {
      if (syncRefreshTimer !== null) clearTimeout(syncRefreshTimer)
      syncRefreshTimer = setTimeout(() => {
        syncRefreshTimer = null
        void refreshTimeHealth(false)
      }, 300)
    })
    return () => {
      clearInterval(interval)
      if (syncRefreshTimer !== null) clearTimeout(syncRefreshTimer)
      unsubscribe?.()
      timeHealthRequest.current += 1
      onlineTimeRequest.current = null
    }
  }, [activeSection, attendanceTimezone, attendanceSettings?.attendanceTimezone, refreshTimeHealth])

  useEffect(() => {
    // Only fetch if data is null or extremely old
    const stats = useAttendanceStore.getState().systemStats
    const isInitial = stats.totalPersons === null

    if (isInitial) {
      loadSystemData()
    }
  }, [loadSystemData])

  useEffect(() => {
    if (activeSection !== 'group' || groupInitialSection !== 'reports') {
      setReportsExportHandlers(null)
    }
  }, [activeSection, groupInitialSection])

  useEffect(() => {
    if (!currentGroup) {
      setAddMemberHandler(null)
    }
  }, [currentGroup])

  const handleClearDatabase = async (skipConfirmation = false) => {
    if (!skipConfirmation) {
      const ok = await dialog.confirm({
        title: 'Clear face data',
        message:
          'Clear all enrolled face data? Groups, members, and attendance history are not affected. Members will need to enroll again before they can be recognized. This cannot be undone.',
        confirmText: 'Clear face data',
        cancelText: 'Cancel',
        confirmVariant: 'danger',
        requireTypedConfirmation: {
          label: 'To confirm, type CLEAR FACE DATA',
          value: 'CLEAR FACE DATA'
        }
      })
      if (!ok) return
    }
    setIsLoading(true)
    try {
      await backendService.clearDatabase()
      notifyDataChanged()
      await loadSystemData()
      await dialog.alert({
        title: 'Face data cleared',
        message: 'All enrolled face data was removed.'
      })
    } catch (error) {
      console.error('Failed to clear database:', error)
      await dialog.alert({
        title: 'Could not clear face data',
        message: "Facenox couldn't clear the enrolled face data. Try again.",
        variant: 'danger'
      })
    } finally {
      setIsLoading(false)
    }
  }

  // Prevent visual stuttering (flickering placeholder/empty-states) during group
  // selection/creation transitions by declaring a virtual self-healing options array.
  // Ensures the newly selected group is instantly recognized by consumers even before
  // background network synchronizations complete.
  const dropdownGroups = useMemo(() => {
    const list = initialGroups.filter((g) => g.id !== 'all')
    if (currentGroup && currentGroup.id !== 'all' && !list.some((g) => g.id === currentGroup.id)) {
      list.push(currentGroup)
    }
    return list
  }, [initialGroups, currentGroup])

  const handleGroupBack = useCallback(() => {
    setActiveSection('attendance')
  }, [setActiveSection])

  const handleExportHandlersReady = useCallback(
    (handlers: { exportCSV: () => void; exportAllGroupsCSV?: () => void }) => {
      setReportsExportHandlers(handlers)
    },
    []
  )

  const handleAddMemberHandlerReady = useCallback((handler: () => void) => {
    setAddMemberHandler(() => handler)
  }, [])

  const handleGroupsChangedInternal = useCallback(
    async (newGroup?: AttendanceGroup) => {
      if (newGroup) {
        useGroupStore.getState().setSelectedGroup(newGroup)
        if (onGroupSelect) {
          onGroupSelect(newGroup)
        }
      }

      await loadSystemData()
      onGroupsChanged?.()
    },
    [loadSystemData, onGroupSelect, onGroupsChanged]
  )

  const dropdownValue = validInitialGroup?.id ?? null

  return {
    activeSection,
    setActiveSection,
    groupInitialSection,
    setGroupInitialSection,
    systemData,
    timeHealthState,
    groups: initialGroups,
    isLoading,
    members: currentGroupMembers,
    triggerCreateGroup,
    setTriggerCreateGroup,
    deselectMemberTrigger,
    setDeselectMemberTrigger,
    hasSelectedMember,
    setHasSelectedMember,
    reportsExportHandlers,
    addMemberHandler,
    toggleQuickSetting,
    updateAudioSetting,
    updateAttendanceSetting,
    handleClearDatabase,
    handleGroupBack,
    handleExportHandlersReady,
    handleAddMemberHandlerReady,
    handleGroupsChanged: handleGroupsChangedInternal,
    dropdownGroups,
    dropdownValue,
    validInitialGroup,
    loadSystemData,
    verifyTimeOnline,
    forceLiveness,
    cloudPolicyReady,
    cloudPolicyError,
    policyOverrides,
    enrollmentSource,
    enrollmentMode,
    setEnrollmentState
  }
}
