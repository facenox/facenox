import { escapeCsvCell } from '../../shared/csv.js'
import { app, Notification, powerSaveBlocker } from 'electron'
import path from 'node:path'
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { backendService } from '../backendService.js'
import { persistentStore } from '../persistentStore.js'
import { withLocalBackendHeaders } from '../localBackendScope.js'
import { DEPARTURE_LABELS, getSessionDepartureStatus, type DepartureSession } from '../../shared/departureStatus.js'
import { formatAttendanceTime, formatAttendanceTimeInput, getAttendanceDateString } from '../../utils/attendanceTime.js'
import { formatDuration } from '../../utils/dateUtils.js'

export interface AutoExportConfig {
  enabled: boolean
  time: string
  directory: string
  format: 'individual_csvs' | 'combined_csv'
  lastExportedDate: string | null
}

export interface GroupRecord {
  id: string
  name: string
  is_active?: boolean
  is_deleted?: boolean
  settings?: {
    attendance_mode?: string
    class_end_time?: string | null
    track_checkout?: boolean
  }
}

export interface MemberRecord {
  id: string
  person_id: string
  name: string
  group_id: string
}

export interface SessionRecord extends DepartureSession {
  id: string
  person_id: string
  group_id: string
  visit_number?: number
  total_hours?: number | null
  is_late?: boolean
  late_minutes?: number | null
  status?: string | null
  notes?: string | null
}

export interface ProcessedGroupData {
  group: GroupRecord
  header: string[]
  rows: string[][]
}

function authHeaders(extra: Record<string, string> = {}) {
  const token = backendService.getToken()
  return withLocalBackendHeaders(token ? { 'X-Facenox-Token': token, ...extra } : { ...extra })
}

function padZero(n: number, len = 2): string {
  return String(n).padStart(len, '0')
}

function formatLocalDate(d: Date): string {
  return `${padZero(d.getMonth() + 1)}/${padZero(d.getDate())}/${d.getFullYear()}`
}

function individualExportFilename(group: GroupRecord, date: string): string {
  const name = [...group.name.normalize('NFC').replace(/[\\/:*?"<>|]/g, '_')]
    .filter((character) => character.charCodeAt(0) >= 32)
    .slice(0, 38)
    .join('')
    .replace(/[. ]+$/, '')
    .trim()
  const groupKey = createHash('sha256').update(group.id).digest('hex').slice(0, 20)
  return `${name || 'Group'} - Attendance (${date}) [${groupKey}].csv`
}

export class AutoExportManager {
  private timer: NodeJS.Timeout | null = null
  private isExporting = false

  public getConfig(): AutoExportConfig {
    const raw = persistentStore.get('autoExport') as AutoExportConfig | undefined
    return {
      enabled: raw?.enabled ?? false,
      time: raw?.time ?? '17:00',
      directory: raw?.directory || this.getDefaultExportDirectory(),
      format: raw?.format === 'individual_csvs' ? 'individual_csvs' : 'combined_csv',
      lastExportedDate: raw?.lastExportedDate ?? null
    }
  }

  public isAllowedByCloudPolicy(): boolean {
    return (
      Boolean(persistentStore.get('sync.organizationId')) && persistentStore.get('sync.policy.allowAutoExport') === true
    )
  }

  public updateConfig(updates: Partial<AutoExportConfig>): AutoExportConfig {
    if (updates.enabled === true && !this.isAllowedByCloudPolicy()) {
      throw new Error('Scheduled daily CSV auto-export requires Facenox Cloud Starter or higher.')
    }
    const current = this.getConfig()
    const updated = { ...current, ...updates }
    persistentStore.set('autoExport', updated)
    return updated
  }

  public getDefaultExportDirectory(): string {
    return path.join(app.getPath('documents'), 'Facenox_Reports')
  }

  public start(): void {
    if (this.timer) {
      clearInterval(this.timer)
    }

    // Check every 60 seconds
    this.timer = setInterval(() => {
      void this.checkAndRunExport()
    }, 60000)

    // Initial check on start
    void this.checkAndRunExport()
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  public async checkAndRunExport(): Promise<boolean> {
    if (!this.isAllowedByCloudPolicy() || !this.getConfig().enabled) return false
    return this.runExport(undefined, true)
  }

  public async triggerExport(targetDate?: string): Promise<boolean> {
    if (!this.isAllowedByCloudPolicy()) {
      throw new Error('Scheduled daily CSV auto-export requires Facenox Cloud Starter or higher.')
    }
    return this.runExport(targetDate, false)
  }

  private async runExport(targetDate: string | undefined, scheduled: boolean): Promise<boolean> {
    if (this.isExporting) return false
    this.isExporting = true

    let blockerId: number | null = null
    try {
      const backendUrl = backendService.getUrl()
      if (!backendUrl) throw new Error('The local service is unavailable for automatic export.')
      const settingsRes = await fetch(`${backendUrl}/attendance/settings`, {
        headers: authHeaders(),
        signal: AbortSignal.timeout(15000)
      })
      if (!settingsRes.ok) {
        throw new Error(`Could not load attendance settings (${settingsRes.status}).`)
      }
      const settings = (await settingsRes.json()) as { attendance_timezone?: string | null }
      const attendanceTimeZone = settings.attendance_timezone
      const now = new Date()
      const dateToExport = targetDate || getAttendanceDateString(now, attendanceTimeZone)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateToExport)) {
        throw new Error('Choose a valid attendance date.')
      }
      const config = this.getConfig()
      if (
        scheduled &&
        (!config.enabled ||
          config.lastExportedDate === dateToExport ||
          formatAttendanceTimeInput(now, attendanceTimeZone) < config.time)
      ) {
        return false
      }
      try {
        blockerId = powerSaveBlocker.start('prevent-app-suspension')
      } catch (blockerErr) {
        console.warn('[AutoExportManager] Could not start power save blocker:', blockerErr)
      }
      const targetDir = config.directory?.trim() || this.getDefaultExportDirectory()

      await fs.mkdir(targetDir, { recursive: true })

      const processedGroups = await this.fetchAndProcessAttendance(backendUrl, dateToExport, attendanceTimeZone)
      if (processedGroups.length === 0) {
        console.warn('[AutoExportManager] No groups or records found to export.')
        this.updateConfig({ lastExportedDate: dateToExport })
        return true
      }

      await this.writeExportFiles(processedGroups, dateToExport, config.format, targetDir)

      this.updateConfig({ lastExportedDate: dateToExport })

      if (Notification.isSupported()) {
        new Notification({
          title: 'Facenox daily report exported',
          body: `Attendance for ${dateToExport} saved to ${path.basename(targetDir)}.`,
          silent: false
        }).show()
      }

      return true
    } catch (err) {
      console.error('[AutoExportManager] Error during auto export:', err)
      return false
    } finally {
      if (blockerId !== null && powerSaveBlocker.isStarted(blockerId)) {
        powerSaveBlocker.stop(blockerId)
      }
      this.isExporting = false
    }
  }

  private async fetchAndProcessAttendance(
    backendUrl: string,
    dateStr: string,
    attendanceTimeZone?: string | null
  ): Promise<ProcessedGroupData[]> {
    // 1. Fetch active groups
    const groupsRes = await fetch(`${backendUrl}/attendance/groups`, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(15000)
    })
    if (!groupsRes.ok) throw new Error(`Could not load groups (${groupsRes.status}).`)

    const allGroups = ((await groupsRes.json()) as GroupRecord[]) || []
    const activeGroups = allGroups.filter((g) => !g.is_deleted && g.is_active !== false)

    const processedList: ProcessedGroupData[] = []

    for (const group of activeGroups) {
      try {
        // Fetch members for this group
        const membersRes = await fetch(`${backendUrl}/attendance/groups/${group.id}/persons`, {
          headers: authHeaders(),
          signal: AbortSignal.timeout(15000)
        })
        if (!membersRes.ok) throw new Error(`Could not load members (${membersRes.status}).`)
        const members = ((await membersRes.json()) as MemberRecord[]) || []

        // Fetch sessions for this group on target date
        const sessionsRes = await fetch(
          `${backendUrl}/attendance/sessions?group_id=${group.id}&start_date=${dateStr}&end_date=${dateStr}`,
          {
            headers: authHeaders(),
            signal: AbortSignal.timeout(15000)
          }
        )
        if (!sessionsRes.ok) throw new Error(`Could not load sessions (${sessionsRes.status}).`)
        const sessions = ((await sessionsRes.json()) as SessionRecord[]) || []

        const sessionMap = new Map<string, SessionRecord[]>()
        for (const s of sessions) {
          const visits = sessionMap.get(s.person_id) ?? []
          visits.push(s)
          sessionMap.set(s.person_id, visits)
        }

        const header = [
          'Name',
          'Date',
          'Visit',
          'Status',
          'Time in',
          'Time out',
          'Departure',
          'Total hours',
          'Late (mins)',
          'Notes'
        ]

        const rows: string[][] = []

        for (const member of members) {
          const visits = sessionMap.get(member.person_id) ?? []
          visits.sort((a, b) => (a.visit_number ?? 1) - (b.visit_number ?? 1))
          for (const session of visits.length ? visits : [undefined]) {
            let status = 'Absent'
            if (session) {
              if (session.is_late) {
                status = 'Late'
              } else if (session.status) {
                status = session.status.charAt(0).toUpperCase() + session.status.slice(1)
              } else {
                status = 'Present'
              }
            }

            let timeIn = ''
            if (session?.check_in_time) {
              const d = new Date(session.check_in_time)
              if (!isNaN(d.getTime())) {
                timeIn = formatAttendanceTime(d, session.check_in_time_timezone || attendanceTimeZone)
              }
            }

            let timeOut = ''
            if (session?.check_out_time) {
              const d = new Date(session.check_out_time)
              if (!isNaN(d.getTime())) {
                timeOut = formatAttendanceTime(d, session.check_out_time_timezone || attendanceTimeZone)
              }
            }

            let totalHoursStr = ''
            if (typeof session?.total_hours === 'number' && Number.isFinite(session.total_hours)) {
              totalHoursStr = formatDuration(Math.round(session.total_hours * 60))
            }

            const lateMinutesStr = session?.late_minutes ? String(session.late_minutes) : ''
            const departureStatus = getSessionDepartureStatus(session, attendanceTimeZone)
            const notesStr = session?.notes || ''

            rows.push([
              member.name || 'Member',
              formatLocalDate(new Date(`${dateStr}T00:00:00`)),
              group.settings?.attendance_mode === 'visits' || visits.length > 1 ?
                String(session?.visit_number ?? (session ? 1 : ''))
              : '',
              status,
              timeIn,
              timeOut,
              departureStatus ? DEPARTURE_LABELS[departureStatus] : '',
              totalHoursStr,
              lateMinutesStr,
              notesStr
            ])
          }
        }

        processedList.push({ group, header, rows })
      } catch (err) {
        throw new Error(`Could not export attendance for ${group.name}.`, { cause: err })
      }
    }

    return processedList
  }

  private async writeExportFiles(
    processedGroups: ProcessedGroupData[],
    dateStr: string,
    format: AutoExportConfig['format'],
    targetDir: string
  ): Promise<void> {
    if (format === 'individual_csvs') {
      for (const { group, header, rows } of processedGroups) {
        const csvContent = [header, ...rows].map((row) => row.map(escapeCsvCell).join(',')).join('\n')
        const filename = individualExportFilename(group, dateStr)
        const filePath = path.join(targetDir, filename)
        await fs.writeFile(filePath, `\uFEFF${csvContent}`, 'utf8')
      }
    } else {
      // Combined flat CSV
      const combinedHeader = [
        'Group',
        'Name',
        'Date',
        'Visit',
        'Status',
        'Time in',
        'Time out',
        'Departure',
        'Total hours',
        'Late (mins)',
        'Notes'
      ]
      const combinedRows: string[][] = []
      for (const { group, rows } of processedGroups) {
        for (const row of rows) {
          combinedRows.push([group.name, ...row])
        }
      }
      const csvContent = [combinedHeader, ...combinedRows].map((row) => row.map(escapeCsvCell).join(',')).join('\n')
      const filename = `All Groups Combined Attendance (${dateStr}).csv`
      const filePath = path.join(targetDir, filename)
      await fs.writeFile(filePath, `\uFEFF${csvContent}`, 'utf8')
    }
  }
}

export const autoExportManager = new AutoExportManager()
