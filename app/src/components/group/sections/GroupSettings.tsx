import { useState, useEffect, useCallback, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { AlertTriangle, ChevronDown, Clock, ExternalLink, Loader2 } from 'lucide-react'
import { Dropdown, InfoPopover, Switch } from '@/components/shared'
import { AttendanceModeInfoPopover } from '@/components/group/shared'
import { attendanceManager } from '@/services'
import { useGroupStore } from '@/components/group/stores'
import { ErrorMessage, useCloudSyncStatus } from '@/components/common'
import { DeleteConfirmationModal } from '@/components/main/components/DeleteConfirmationModal'
import type { AttendanceGroup, AttendanceMode } from '@/types/recognition'

interface GroupSettingsProps {
  group: AttendanceGroup
  onGroupsChanged?: (newGroup?: AttendanceGroup) => void
}

const SETTINGS_STATUS_SWAP_DURATION = 0.14
const SETTINGS_PANEL_ANIMATION_DURATION = 0.18

const formatTimeDisplay = (time?: string | null) => {
  if (!time) return { time: '08:00', period: 'AM' }
  try {
    const [hours, minutes] = time.split(':').map(Number)
    const period = hours >= 12 ? 'PM' : 'AM'
    const displayHours = hours % 12 || 12
    return {
      time: `${displayHours}:${String(minutes).padStart(2, '0')}`,
      period
    }
  } catch {
    return { time: time || '08:00', period: '' }
  }
}

export function GroupSettings({ group, onGroupsChanged }: GroupSettingsProps) {
  const setSelectedGroup = useGroupStore((state) => state.setSelectedGroup)
  const deleteGroup = useGroupStore((state) => state.deleteGroup)
  const { isReady, isPaired, allowKioskDirectoryManagement, cloudUrl, organizationSlug } = useCloudSyncStatus()
  const isCloudManaged = isReady && isPaired && !allowKioskDirectoryManagement
  const isDeleteDisabled = !isReady || isCloudManaged
  const cloudGroupsUrl =
    isPaired && organizationSlug ? `${cloudUrl}/app/${encodeURIComponent(organizationSlug)}/groups` : `${cloudUrl}/app`

  const [isDeleteModalOpen, setIsDeleteModalOpen] = useState(false)
  const [isDeleting, setIsDeleting] = useState(false)
  const [isDangerZoneOpen, setIsDangerZoneOpen] = useState(false)

  const [lateThresholdEnabled, setLateThresholdEnabled] = useState(Boolean(group.settings?.late_threshold_enabled))
  const [classStartTime, setClassStartTime] = useState(group.settings?.class_start_time || '08:00')
  const [classEndTime, setClassEndTime] = useState(group.settings?.class_end_time || '17:00')
  const [lateThresholdMinutes, setLateThresholdMinutes] = useState(group.settings?.late_threshold_minutes ?? 15)
  const [trackCheckout, setTrackCheckout] = useState(Boolean(group.settings?.track_checkout))
  const [minCheckoutDelayMinutes, setMinCheckoutDelayMinutes] = useState(
    group.settings?.min_checkout_delay_minutes ?? 15
  )
  const [attendanceMode, setAttendanceMode] = useState<AttendanceMode>(
    group.settings?.attendance_mode ?? (group.settings?.track_checkout ? 'work_hours' : 'attendance')
  )
  const showsLateTracking = true
  const showsDepartureRules = attendanceMode === 'work_hours'
  const [saveError, setSaveError] = useState<string | null>(null)
  const currentGroupIdRef = useRef(group.id)
  useEffect(() => {
    currentGroupIdRef.current = group.id
  }, [group.id])
  const mountedRef = useRef(false)
  const saveContextRef = useRef({
    groupId: group.id,
    confirmed: group,
    revision: 0,
    pending: null as Promise<void> | null
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const applySettings = useCallback((savedGroup: AttendanceGroup) => {
    setLateThresholdEnabled(Boolean(savedGroup.settings?.late_threshold_enabled))
    setClassStartTime(savedGroup.settings?.class_start_time || '08:00')
    setClassEndTime(savedGroup.settings?.class_end_time || '17:00')
    setLateThresholdMinutes(savedGroup.settings?.late_threshold_minutes ?? 15)
    setTrackCheckout(Boolean(savedGroup.settings?.track_checkout))
    setMinCheckoutDelayMinutes(savedGroup.settings?.min_checkout_delay_minutes ?? 15)
    setAttendanceMode(
      savedGroup.settings?.attendance_mode ?? (savedGroup.settings?.track_checkout ? 'work_hours' : 'attendance')
    )
  }, [])

  const handleDeleteGroup = async () => {
    if (isDeleteDisabled || isDeleting) return
    setIsDeleting(true)
    try {
      await deleteGroup(group.id)
      setIsDeleteModalOpen(false)
      onGroupsChanged?.()
    } catch (err) {
      console.error('Failed to delete group:', err)
    } finally {
      setIsDeleting(false)
    }
  }

  useEffect(() => {
    if (saveContextRef.current.groupId !== group.id) {
      saveContextRef.current = { groupId: group.id, confirmed: group, revision: 0, pending: null }
      setSaveError(null)
    }
    if (!saveContextRef.current.pending) {
      saveContextRef.current.confirmed = group
      applySettings(group)
    }
  }, [group, applySettings])

  const saveSettings = useCallback(
    (newSettings: NonNullable<AttendanceGroup['settings']>) => {
      const context = saveContextRef.current
      const revision = ++context.revision
      setSaveError(null)
      const isCurrent = () =>
        mountedRef.current &&
        currentGroupIdRef.current === context.groupId &&
        saveContextRef.current === context &&
        context.revision === revision
      const persist = async () => {
        try {
          const saved = await attendanceManager.updateGroup(context.groupId, {
            settings: newSettings
          })
          if (saved === false) throw new Error('Group rules were not saved.')
          context.confirmed = { ...context.confirmed, settings: newSettings }
          if (isCurrent()) {
            setSelectedGroup(context.confirmed)
            onGroupsChanged?.(context.confirmed)
          }
        } catch (err) {
          console.error('Failed to save group settings:', err)
          if (isCurrent()) {
            applySettings(context.confirmed)
            setSelectedGroup(context.confirmed)
            onGroupsChanged?.(context.confirmed)
            setSaveError('Could not save group rules. Last saved rules restored. Try again.')
          }
        }
      }
      // Serialize writes, not just responses, so an older request cannot win in the database.
      const pending = (context.pending ? context.pending.then(persist) : persist()).finally(() => {
        if (context.pending === pending) context.pending = null
      })
      context.pending = pending
      return pending
    },
    [onGroupsChanged, setSelectedGroup, applySettings]
  )

  const handleLateToggle = (enabled: boolean) => {
    setLateThresholdEnabled(enabled)
    saveSettings({
      ...group.settings,
      late_threshold_enabled: enabled,
      class_start_time: classStartTime,
      class_end_time: attendanceMode === 'work_hours' ? classEndTime : null,
      attendance_mode: attendanceMode,
      late_threshold_minutes: lateThresholdMinutes,
      track_checkout: trackCheckout,
      min_checkout_delay_minutes: minCheckoutDelayMinutes
    })
  }

  const handleStartTimeChange = (time: string) => {
    setClassStartTime(time)
    saveSettings({
      ...group.settings,
      late_threshold_enabled: lateThresholdEnabled,
      class_start_time: time,
      class_end_time: attendanceMode === 'work_hours' ? classEndTime : null,
      attendance_mode: attendanceMode,
      late_threshold_minutes: lateThresholdMinutes,
      track_checkout: trackCheckout,
      min_checkout_delay_minutes: minCheckoutDelayMinutes
    })
  }

  const handleLateThresholdChange = (mins: number) => {
    setLateThresholdMinutes(mins)
    saveSettings({
      ...group.settings,
      late_threshold_enabled: lateThresholdEnabled,
      class_start_time: classStartTime,
      class_end_time: attendanceMode === 'work_hours' ? classEndTime : null,
      attendance_mode: attendanceMode,
      late_threshold_minutes: mins,
      track_checkout: trackCheckout,
      min_checkout_delay_minutes: minCheckoutDelayMinutes
    })
  }

  const handleEndTimeChange = (time: string) => {
    setClassEndTime(time)
    saveSettings({
      ...group.settings,
      late_threshold_enabled: lateThresholdEnabled,
      class_start_time: classStartTime,
      class_end_time: attendanceMode === 'work_hours' ? time : null,
      attendance_mode: attendanceMode,
      late_threshold_minutes: lateThresholdMinutes,
      track_checkout: trackCheckout,
      min_checkout_delay_minutes: minCheckoutDelayMinutes
    })
  }

  const handleMinCheckoutDelayChange = (minutes: number) => {
    setMinCheckoutDelayMinutes(minutes)
    saveSettings({
      ...group.settings,
      late_threshold_enabled: lateThresholdEnabled,
      class_start_time: classStartTime,
      class_end_time: attendanceMode === 'work_hours' ? classEndTime : null,
      attendance_mode: attendanceMode,
      late_threshold_minutes: lateThresholdMinutes,
      track_checkout: trackCheckout,
      min_checkout_delay_minutes: minutes
    })
  }

  const handleAttendanceModeChange = (mode: AttendanceMode) => {
    setAttendanceMode(mode)
    const tracksTimeOut = mode !== 'attendance'
    setTrackCheckout(tracksTimeOut)
    saveSettings({
      ...group.settings,
      attendance_mode: mode,
      track_checkout: tracksTimeOut,
      class_end_time: mode === 'work_hours' ? classEndTime : null,
      late_threshold_enabled: lateThresholdEnabled,
      class_start_time: classStartTime,
      late_threshold_minutes: lateThresholdMinutes,
      min_checkout_delay_minutes: minCheckoutDelayMinutes
    })
  }

  return (
    <div className='custom-scroll relative flex min-h-0 w-full flex-1 flex-col overflow-x-hidden overflow-y-auto'>
      <div className='mx-auto flex min-h-full w-full max-w-[900px] flex-1 flex-col gap-6 px-10 pt-8 pb-10'>
        {saveError && <ErrorMessage message={saveError} />}
        <div className='overflow-hidden'>
          <div className='flex items-center justify-between gap-4 pt-6 pb-2'>
            <h3 className='text-[10px] font-extrabold tracking-[0.2em] text-white/55 uppercase'>Rules</h3>
            {isCloudManaged && (
              <button
                type='button'
                onClick={() => window.open(cloudGroupsUrl, '_blank', 'noopener,noreferrer')}
                className='inline-flex items-center gap-1.5 text-xs font-medium text-cyan-400 transition-colors hover:text-cyan-300'>
                <span>Edit in web dashboard</span>
                <ExternalLink className='size-3' />
              </button>
            )}
          </div>

          {isCloudManaged ?
            <div className='py-2'>
              <div className='flex flex-col'>
                <div className='flex items-center justify-between gap-4 py-4'>
                  <div className='min-w-0 flex-1'>
                    <div className='text-sm font-medium text-white/90'>Mode</div>
                    <div className='text-xs font-normal text-white/65'>
                      {attendanceMode === 'attendance' && 'Marks a member present on their first scan each day.'}
                      {attendanceMode === 'work_hours' && 'One arrival and departure each day.'}
                      {attendanceMode === 'visits' && 'Records separate visits when members leave and return.'}
                    </div>
                  </div>
                  <div className='shrink-0 text-right text-xs font-medium text-white/85'>
                    {attendanceMode === 'attendance' && 'Attendance'}
                    {attendanceMode === 'work_hours' && 'Time in & time out'}
                    {attendanceMode === 'visits' && 'Visits'}
                  </div>
                </div>

                <div className='h-px w-full bg-white/8' />
                <div className='flex items-center justify-between gap-4 py-4'>
                  <div className='min-w-0 flex-1'>
                    <div className='text-sm font-medium text-white/90'>Late tracking</div>
                    <div className='text-xs font-normal text-white/65'>
                      {lateThresholdEnabled ?
                        'Flag arrivals after the scheduled start time and grace period.'
                      : 'Late tracking is disabled.'}
                    </div>
                  </div>
                  <div className='shrink-0 text-right text-xs font-medium text-white/85'>
                    {lateThresholdEnabled ?
                      `${formatTimeDisplay(classStartTime).time} ${formatTimeDisplay(classStartTime).period} (${lateThresholdMinutes === 0 ? 'Exact' : `${lateThresholdMinutes}m grace`})`
                    : 'Off'}
                  </div>
                </div>

                {showsDepartureRules && (
                  <>
                    <div className='h-px w-full bg-white/8' />
                    <div className='flex items-center justify-between gap-4 py-4'>
                      <div className='min-w-0 flex-1'>
                        <div className='text-sm font-medium text-white/90'>Time in &amp; time out</div>
                        <div className='text-xs font-normal text-white/65'>
                          Scheduled end time and minimum time before Time out.
                        </div>
                      </div>
                      <div className='shrink-0 text-right text-xs font-medium text-white/85'>
                        {`${formatTimeDisplay(classEndTime || '17:00').time} ${formatTimeDisplay(classEndTime || '17:00').period}, min ${minCheckoutDelayMinutes}m`}
                      </div>
                    </div>
                  </>
                )}

                {attendanceMode === 'visits' && (
                  <>
                    <div className='h-px w-full bg-white/8' />
                    <div className='flex items-center justify-between gap-4 py-4'>
                      <div className='min-w-0 flex-1'>
                        <div className='text-sm font-medium text-white/90'>Visit rules</div>
                        <div className='text-xs font-normal text-white/65'>Minimum time before ending a visit.</div>
                      </div>
                      <div className='shrink-0 text-right text-xs font-medium text-white/85'>
                        {`Min ${minCheckoutDelayMinutes}m`}
                      </div>
                    </div>
                  </>
                )}

                <p className='pt-2 text-[11px] text-white/45'>
                  Managed in Facenox. Changes made in the web dashboard sync automatically to this computer.
                </p>
              </div>
            </div>
          : <div className='py-2'>
              <div className='flex flex-col'>
                <div className='flex items-center gap-4 py-4'>
                  <div className='min-w-0 flex-1'>
                    <div className='flex items-center gap-1.5'>
                      <div className='text-sm font-medium text-white/90'>Mode</div>
                      <AttendanceModeInfoPopover />
                    </div>
                    <div className='text-xs font-normal text-white/65'>Choose what to record for this group.</div>
                  </div>
                  <div className='flex w-[180px] shrink-0 justify-end'>
                    <Dropdown
                      fit
                      options={[
                        { value: 'attendance', label: 'Attendance' },
                        { value: 'work_hours', label: 'Time in & time out' },
                        { value: 'visits', label: 'Visits' }
                      ]}
                      value={attendanceMode}
                      onChange={(value) => value && handleAttendanceModeChange(value as AttendanceMode)}
                      allowClear={false}
                      menuWidth={180}
                      buttonClassName='h-8 !border-white/10 !bg-white/5 px-2.5 text-xs font-medium text-white/90 hover:!border-white/20 hover:!bg-white/[0.08]'
                      optionClassName='text-xs'
                    />
                  </div>
                </div>

                <div className='relative flex items-center gap-4 py-2.5 pl-4'>
                  <div className='pointer-events-none absolute top-0 bottom-1/2 left-0 w-3 rounded-bl-sm border-b border-l border-white/10' />
                  <div className='relative min-h-4 min-w-0 flex-1 text-xs text-white/60'>
                    <AnimatePresence initial={false} mode='wait'>
                      <motion.div
                        key={attendanceMode}
                        initial={{ opacity: 0, y: -2 }}
                        animate={{ opacity: 1, y: 0 }}
                        exit={{ opacity: 0, y: 2 }}
                        transition={{ duration: SETTINGS_STATUS_SWAP_DURATION }}>
                        {attendanceMode === 'attendance' && 'Marks a member present on their first scan each day.'}
                        {attendanceMode === 'work_hours' && 'Records Time in and Time out from member scans.'}
                        {attendanceMode === 'visits' && 'Records each visit separately.'}
                      </motion.div>
                    </AnimatePresence>
                  </div>
                </div>

                {showsLateTracking && (
                  <>
                    <div className='mt-2 h-px w-full bg-white/8' />
                    <div className='flex items-center gap-4 py-4'>
                      <div className='min-w-0 flex-1'>
                        <div className='flex items-center gap-1.5'>
                          <div className='text-sm font-medium text-white/90'>Late tracking</div>
                          <InfoPopover
                            title='Late tracking'
                            description='Flag arrivals after the scheduled start time and grace period.'
                            details={[
                              'Set the start time and grace period for this group.',
                              'Late status appears in the overview, member history, and CSV reports.'
                            ]}
                            side='right'
                          />
                        </div>
                        <div className='relative min-h-4'>
                          <AnimatePresence mode='wait'>
                            <motion.div
                              key={String(lateThresholdEnabled)}
                              initial={{ opacity: 0, y: -2 }}
                              animate={{ opacity: 1, y: 0 }}
                              exit={{ opacity: 0, y: 2 }}
                              transition={{ duration: SETTINGS_STATUS_SWAP_DURATION }}
                              className='text-xs font-normal text-white/65'>
                              {lateThresholdEnabled ?
                                'Flag arrivals after the scheduled start time and grace period.'
                              : 'Late tracking is disabled.'}
                            </motion.div>
                          </AnimatePresence>
                        </div>
                      </div>

                      <Switch checked={lateThresholdEnabled} onChange={handleLateToggle} ariaLabel='Late tracking' />
                    </div>

                    <AnimatePresence>
                      {lateThresholdEnabled && (
                        <motion.div
                          initial={{ height: 0, opacity: 0 }}
                          animate={{ height: 'auto', opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }}
                          transition={{
                            duration: SETTINGS_PANEL_ANIMATION_DURATION,
                            ease: 'easeOut'
                          }}
                          className='overflow-hidden'>
                          <div className='flex flex-col'>
                            {/* Scheduled Start Time */}
                            <div className='relative flex items-center gap-4 pt-2.5 pb-2.5 pl-4'>
                              <div className='pointer-events-none absolute top-0 bottom-0 left-0 w-px bg-white/10' />
                              <div className='pointer-events-none absolute top-1/2 left-0 h-px w-3 -translate-y-1/2 bg-white/10' />

                              <div className='min-w-0 flex-1'>
                                <div className='text-xs text-white/65'>Scheduled start time:</div>
                              </div>
                              <div className='group relative flex shrink-0 items-center overflow-hidden rounded-md border border-white/10 bg-white/5 px-2.5 py-1 transition-all duration-150 focus-within:border-white/20 focus-within:ring-1 focus-within:ring-white/20 hover:border-white/20 hover:bg-white/8'>
                                <Clock className='mr-2 size-3 text-white/40 transition-colors group-hover:text-white/70' />
                                <div className='flex items-baseline gap-1 font-mono text-xs font-bold text-white/90'>
                                  <span>{formatTimeDisplay(classStartTime).time}</span>
                                  <span className='text-[10px] font-medium text-white/55'>
                                    {formatTimeDisplay(classStartTime).period}
                                  </span>
                                </div>
                                <input
                                  type='time'
                                  title=''
                                  aria-label='Scheduled start time'
                                  value={classStartTime || '08:00'}
                                  onChange={(e) => handleStartTimeChange(e.target.value)}
                                  onClick={(e) => e.currentTarget.showPicker?.()}
                                  className='absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0 [&::-webkit-calendar-picker-indicator]:hidden'
                                />
                              </div>
                            </div>

                            {/* Late Threshold */}
                            <div className='relative flex items-center gap-4 pt-2.5 pb-2.5 pl-4'>
                              <div className='pointer-events-none absolute top-0 bottom-1/2 left-0 w-3 rounded-bl-sm border-b border-l border-white/10' />

                              <div className='min-w-0 flex-1'>
                                <div className='text-xs text-white/65'>Grace period:</div>
                              </div>

                              <div className='ml-auto flex shrink-0 items-center gap-3.5'>
                                {([0, 5, 10, 15, 30, 45, 60] as const).map((mins) => (
                                  <button
                                    key={mins}
                                    type='button'
                                    onClick={() => handleLateThresholdChange(mins)}
                                    className={`relative min-w-[20px] py-1 text-center text-[11px] font-extrabold tracking-wider transition-all duration-150 ${
                                      lateThresholdMinutes === mins ? 'text-cyan-400' : (
                                        'text-white/40 hover:text-white/70'
                                      )
                                    }`}>
                                    {mins === 0 ? 'Exact' : `${mins}m`}
                                    {lateThresholdMinutes === mins && (
                                      <motion.div
                                        layoutId='lateUnderline'
                                        className='absolute right-1.5 bottom-[-3px] left-1.5 h-[2px] rounded-[1px] bg-cyan-400'
                                        transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                                      />
                                    )}
                                  </button>
                                ))}
                              </div>
                            </div>
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </>
                )}
              </div>

              <AnimatePresence initial={false} mode='wait'>
                <motion.div
                  key={attendanceMode}
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  exit={{ height: 0, opacity: 0 }}
                  transition={{ duration: SETTINGS_PANEL_ANIMATION_DURATION, ease: 'easeOut' }}
                  className='overflow-hidden'>
                  {showsDepartureRules && <div className='h-px w-full bg-white/8' />}

                  {showsDepartureRules && (
                    <div className='flex flex-col'>
                      <div className='flex items-center gap-4 py-4'>
                        <div className='min-w-0 flex-1'>
                          <div className='flex items-center gap-1.5'>
                            <div className='text-sm font-medium text-white/90'>Time in &amp; time out</div>
                            <InfoPopover
                              title='Time in & time out'
                              description='Records Time in and Time out from member scans.'
                              details={[
                                'The first scan records Time in.',
                                'The next eligible scan records Time out after the minimum time below.',
                                'After Time out, additional scans are ignored until the next day.',
                                'Calculates total hours between Time in and Time out.',
                                'Compares Time out with the scheduled end time to show Undertime or Overtime.',
                                'The scheduled end time does not record Time out automatically.'
                              ]}
                              side='right'
                            />
                          </div>
                          <div className='relative min-h-4'>
                            <AnimatePresence mode='wait'>
                              <motion.div
                                key='work-hours-description'
                                initial={{ opacity: 0, y: -2 }}
                                animate={{ opacity: 1, y: 0 }}
                                exit={{ opacity: 0, y: 2 }}
                                transition={{ duration: SETTINGS_STATUS_SWAP_DURATION }}
                                className='text-xs font-normal text-white/65'>
                                Records Time in and Time out from member scans.
                              </motion.div>
                            </AnimatePresence>
                          </div>
                        </div>
                      </div>

                      <AnimatePresence>
                        {showsDepartureRules && (
                          <motion.div
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: 'auto', opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            transition={{
                              duration: SETTINGS_PANEL_ANIMATION_DURATION,
                              ease: 'easeOut'
                            }}
                            className='overflow-hidden'>
                            <div className='flex flex-col'>
                              {/* Scheduled End Time */}
                              <div className='relative flex items-center gap-4 pt-2.5 pb-2.5 pl-4'>
                                <div className='pointer-events-none absolute top-0 bottom-1/2 left-0 w-3 rounded-bl-sm border-b border-l border-white/10' />

                                <div className='min-w-0 flex-1'>
                                  <div className='text-xs text-white/65'>Scheduled end time:</div>
                                </div>
                                <div className='group relative flex shrink-0 items-center overflow-hidden rounded-md border border-white/10 bg-white/5 px-2.5 py-1 transition-all duration-150 focus-within:border-white/20 focus-within:ring-1 focus-within:ring-white/20 hover:border-white/20 hover:bg-white/8'>
                                  <Clock className='mr-2 size-3 text-white/40 transition-colors group-hover:text-white/70' />
                                  <div className='flex items-baseline gap-1 font-mono text-xs font-bold text-white/90'>
                                    <span>{formatTimeDisplay(classEndTime || '17:00').time}</span>
                                    <span className='text-[10px] font-medium text-white/55'>
                                      {formatTimeDisplay(classEndTime || '17:00').period}
                                    </span>
                                  </div>
                                  <input
                                    type='time'
                                    title=''
                                    aria-label='Scheduled end time'
                                    value={classEndTime || '17:00'}
                                    onChange={(e) => handleEndTimeChange(e.target.value)}
                                    onClick={(e) => e.currentTarget.showPicker?.()}
                                    className='absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0 [&::-webkit-calendar-picker-indicator]:hidden'
                                  />
                                </div>
                              </div>
                              <div className='relative flex items-center gap-4 pt-2.5 pb-2.5 pl-4'>
                                <div className='pointer-events-none absolute top-0 bottom-1/2 left-0 w-3 rounded-bl-sm border-b border-l border-white/10' />
                                <div className='min-w-0 flex-1 text-xs text-white/65'>
                                  Minimum time before Time out:
                                </div>
                                <div className='ml-auto flex shrink-0 items-center gap-3.5'>
                                  {([5, 15, 30, 60] as const).map((minutes) => (
                                    <button
                                      key={minutes}
                                      type='button'
                                      onClick={() => handleMinCheckoutDelayChange(minutes)}
                                      className={`relative min-w-[20px] py-1 text-center text-[11px] font-extrabold tracking-wider transition-all duration-150 ${
                                        minCheckoutDelayMinutes === minutes ? 'text-cyan-400' : (
                                          'text-white/40 hover:text-white/70'
                                        )
                                      }`}>
                                      {minutes}m
                                      {minCheckoutDelayMinutes === minutes && (
                                        <motion.div
                                          layoutId='checkoutDelayUnderline'
                                          className='absolute right-1.5 bottom-[-3px] left-1.5 h-[2px] rounded-[1px] bg-cyan-400'
                                          transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                                        />
                                      )}
                                    </button>
                                  ))}
                                </div>
                              </div>
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  )}

                  {attendanceMode === 'visits' && (
                    <>
                      <div className='mt-2 h-px w-full bg-white/8' />
                      <div className='flex items-center gap-4 py-4'>
                        <div className='min-w-0 flex-1'>
                          <div className='flex items-center gap-1.5'>
                            <div className='text-sm font-medium text-white/90'>Visit rules</div>
                            <InfoPopover
                              title='Visit rules'
                              description='Set the minimum time before ending a visit.'
                              details={[
                                'The first scan starts a visit.',
                                'The next eligible scan ends the visit.',
                                'An eligible later scan starts the next visit on the same day.'
                              ]}
                              side='right'
                            />
                          </div>
                          <div className='text-xs font-normal text-white/65'>
                            Set the minimum time before ending a visit.
                          </div>
                        </div>
                      </div>
                      <div className='relative flex items-center gap-4 py-2.5 pl-4'>
                        <div className='pointer-events-none absolute top-0 bottom-1/2 left-0 w-3 rounded-bl-sm border-b border-l border-white/10' />
                        <div className='min-w-0 flex-1 text-xs text-white/65'>Minimum visit duration:</div>
                        <div className='ml-auto flex shrink-0 items-center gap-3.5'>
                          {([5, 15, 30, 60] as const).map((minutes) => (
                            <button
                              key={minutes}
                              type='button'
                              onClick={() => handleMinCheckoutDelayChange(minutes)}
                              className={`relative min-w-[20px] py-1 text-center text-[11px] font-extrabold tracking-wider transition-all duration-150 ${
                                minCheckoutDelayMinutes === minutes ? 'text-cyan-400' : (
                                  'text-white/40 hover:text-white/70'
                                )
                              }`}>
                              {minutes}m
                              {minCheckoutDelayMinutes === minutes && (
                                <motion.div
                                  layoutId='visitDurationUnderline'
                                  className='absolute right-1.5 bottom-[-3px] left-1.5 h-[2px] rounded-[1px] bg-cyan-400'
                                  transition={{ type: 'spring', stiffness: 380, damping: 30 }}
                                />
                              )}
                            </button>
                          ))}
                        </div>
                      </div>
                    </>
                  )}
                </motion.div>
              </AnimatePresence>
            </div>
          }
        </div>

        <span className='sr-only'>Danger zone toggle</span>
        {/* Danger Zone */}
        <section className='relative mt-auto flex w-full flex-col items-center overflow-hidden pt-8 pb-2'>
          {/* Sleek fading gradient divider to match the centered design */}
          <div className='absolute top-0 right-0 left-0 h-[1px] bg-gradient-to-r from-transparent via-rose-500/20 to-transparent' />
          {/* Sleek centered trigger */}
          <button
            type='button'
            onClick={() => setIsDangerZoneOpen(!isDangerZoneOpen)}
            className='group flex items-center gap-2.5 rounded-md border-0 bg-transparent px-5 py-2 text-[11px] font-extrabold tracking-[0.2em] text-rose-500/40 uppercase shadow-none transition-all duration-300 outline-none hover:bg-rose-500/[0.04] hover:text-rose-400 focus:outline-none active:scale-95'>
            <AlertTriangle className='size-3 opacity-60 transition-transform group-hover:scale-110' />
            <span>Danger zone</span>
            <ChevronDown
              className={`inline-block size-3 opacity-50 transition-transform duration-200 ${
                isDangerZoneOpen ? 'rotate-180' : ''
              }`}
            />
          </button>

          <AnimatePresence>
            {isDangerZoneOpen && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: SETTINGS_PANEL_ANIMATION_DURATION, ease: 'easeOut' }}
                className='w-full overflow-hidden'>
                <div className='w-full divide-y divide-rose-500/5 pt-4 pb-8'>
                  <div className='flex flex-col gap-6 py-6 md:flex-row md:items-center md:justify-between'>
                    <div className='min-w-0 flex-1 text-left'>
                      <h4 className='text-[15px] font-semibold text-rose-400/80'>Delete this group</h4>
                      <p className='mt-1.5 text-[13px] leading-relaxed text-white/65'>
                        Remove this group, its member profiles, and enrolled face templates. Attendance history is
                        retained.
                        <span className='mt-1 block text-[12px] font-medium text-rose-400/85'>
                          This action cannot be undone.
                        </span>
                        {isCloudManaged && (
                          <span className='mt-1 block text-xs text-white/50'>
                            Managed in Facenox. Group deletion is unavailable on this computer.
                          </span>
                        )}
                      </p>
                    </div>

                    {isCloudManaged ?
                      <button
                        type='button'
                        onClick={() => window.open(cloudGroupsUrl, '_blank', 'noopener,noreferrer')}
                        className='inline-flex shrink-0 items-center gap-1.5 self-start text-xs font-medium text-cyan-400 transition-colors hover:text-cyan-300 md:self-center'>
                        <span>Edit in web dashboard</span>
                        <ExternalLink aria-hidden='true' className='size-3' />
                      </button>
                    : <button
                        type='button'
                        onClick={() => setIsDeleteModalOpen(true)}
                        disabled={isDeleteDisabled || isDeleting}
                        className='flex shrink-0 items-center justify-center gap-2 self-start rounded-lg border border-rose-500/25 bg-rose-500/10 px-5 py-2 text-[12px] font-bold text-rose-400 transition-all hover:border-rose-500/40 hover:bg-rose-500/20 active:scale-95 disabled:opacity-20 md:self-center'>
                        {isDeleting && <Loader2 className='size-3.5 animate-spin' />}
                        <span>Delete group</span>
                      </button>
                    }
                  </div>
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </section>
      </div>

      <DeleteConfirmationModal
        showDeleteConfirmation={isDeleteModalOpen}
        groupToDelete={group}
        currentGroup={group}
        cancelDeleteGroup={() => setIsDeleteModalOpen(false)}
        confirmDeleteGroup={handleDeleteGroup}
      />
    </div>
  )
}
