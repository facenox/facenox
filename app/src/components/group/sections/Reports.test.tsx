import type { ReactNode } from 'react'
import { screen, fireEvent, act, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { Reports } from '@/components/group/sections/Reports'
import { useGroupStore } from '@/components/group/stores'
import { useAttendanceStore } from '@/components/main/stores'
import { createAttendanceGroup, createAttendanceMember, createAttendanceSession } from '@/test/fixtures'
import { renderWithProviders } from '@/test/utils/renderWithProviders'
import { attendanceManager } from '@/services/AttendanceManager'
import { createSyncConfig } from '@/test/mocks/electron'
import type { RowData } from './reports/types'

const mockUseReportData = vi.fn()
const mockUseReportViews = vi.fn()
const mockUseReportTransform = vi.fn()
const mockExportReportToCSV = vi.fn()
const mockExportAllGroupsReportToCSV = vi.fn()
const mockExportAllGroupsReportToIndividualCSVs = vi.fn()

vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
  motion: {
    div: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => <div {...props}>{children}</div>,
    span: ({ children, ...props }: React.HTMLAttributes<HTMLSpanElement>) => <span {...props}>{children}</span>,
    button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
      <button {...props}>{children}</button>
    )
  }
}))

vi.mock('@/components/group/sections/reports/hooks/useReportData', () => ({
  useReportData: (...args: unknown[]) => mockUseReportData(...args)
}))

vi.mock('@/components/group/sections/reports/hooks/useReportViews', () => ({
  useReportViews: (...args: unknown[]) => mockUseReportViews(...args)
}))

vi.mock('@/components/group/sections/reports/hooks/useReportTransform', () => ({
  useReportTransform: (...args: unknown[]) => mockUseReportTransform(...args)
}))

vi.mock('@/components/group/sections/reports/utils/exportUtils', () => ({
  exportReportToCSV: (...args: unknown[]) => mockExportReportToCSV(...args),
  exportAllGroupsReportToCSV: (...args: unknown[]) => mockExportAllGroupsReportToCSV(...args),
  exportAllGroupsReportToIndividualCSVs: (...args: unknown[]) => mockExportAllGroupsReportToIndividualCSVs(...args)
}))

vi.mock('@/components/group/sections/reports/components/ReportToolbar', () => ({
  ReportToolbar: ({
    onStartDateChange,
    onEndDateChange,
    search,
    setSearch
  }: {
    onStartDateChange: (value: string) => void
    onEndDateChange: (value: string) => void
    search: string
    setSearch: (value: string) => void
  }) => (
    <div>
      <button type='button' onClick={() => onStartDateChange('2026-04-01')}>
        Set Start
      </button>
      <button type='button' onClick={() => onEndDateChange('2026-04-07')}>
        Set End
      </button>
      <button type='button' onClick={() => setSearch(search ? '' : 'alice')}>
        Toggle Search
      </button>
    </div>
  )
}))

vi.mock('@/components/group/sections/reports/components/ReportTable', () => ({
  ReportTable: ({
    groupedRows,
    error,
    attendanceTimeZone,
    onEditRow
  }: {
    groupedRows: Record<string, RowData[]>
    error?: string | null
    attendanceTimeZone?: string | null
    onEditRow?: (row: RowData) => void
  }) => (
    <div>
      {error && <div>{error}</div>}
      <div>Mock Report Table ({Object.keys(groupedRows).length})</div>
      <div data-testid='report-timezone'>{attendanceTimeZone}</div>
      {onEditRow && groupedRows.__all__?.[0] && (
        <button type='button' onClick={() => onEditRow(groupedRows.__all__[0])}>
          Correct attendance
        </button>
      )}
    </div>
  )
}))

function resetGroupStore() {
  useGroupStore.setState({
    selectedGroup: null,
    groups: [],
    members: [],
    loading: false,
    error: null,
    lastDeletedGroupId: null
  })
}

function defaultViewsState() {
  return {
    visibleColumns: ['name', 'date', 'status', 'check_in_time'],
    setVisibleColumns: vi.fn(),
    groupBy: 'none',
    setGroupBy: vi.fn(),
    statusFilter: 'all',
    setStatusFilter: vi.fn(),
    search: '',
    setSearch: vi.fn()
  }
}

describe('Reports', () => {
  beforeEach(() => {
    vi.mocked(window.electronAPI.sync.getConfig).mockResolvedValue(createSyncConfig({ connected: false }))
    mockExportReportToCSV.mockReturnValue({ success: true })
    mockExportAllGroupsReportToCSV.mockResolvedValue({ success: true })
    mockExportAllGroupsReportToIndividualCSVs.mockResolvedValue({ success: true })
    resetGroupStore()
    useAttendanceStore.setState({ attendanceTimezone: null })
    mockUseReportViews.mockReturnValue(defaultViewsState())
    mockUseReportTransform.mockReturnValue({
      groupedRows: { __all__: [] },
      daysTracked: 7,
      allColumns: []
    })
    mockUseReportData.mockReturnValue({
      report: null,
      sessions: [],
      members: [],
      loading: false,
      error: null,
      generateReport: vi.fn()
    })
  })

  it('shows the loading state', () => {
    mockUseReportData.mockReturnValue({
      report: null,
      sessions: [],
      members: [],
      loading: true,
      error: null,
      generateReport: vi.fn()
    })

    renderWithProviders(<Reports group={createAttendanceGroup()} />)
    expect(screen.getByText('Generating report')).toBeInTheDocument()
  })

  it('shows the empty members state', () => {
    renderWithProviders(<Reports group={createAttendanceGroup()} onAddMember={vi.fn()} />)

    expect(screen.getByText('This group has no members')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add member' })).toBeInTheDocument()
  })

  it('renders the table when members exist', () => {
    useGroupStore.setState({
      members: [createAttendanceMember({ person_id: 'member-1', name: 'Alice' })]
    })
    mockUseReportData.mockReturnValue({
      report: null,
      sessions: [],
      members: useGroupStore.getState().members,
      loading: false,
      error: null,
      generateReport: vi.fn()
    })
    mockUseReportTransform.mockReturnValue({
      groupedRows: { __all__: [{ person_id: 'member-1' }] },
      daysTracked: 7,
      allColumns: []
    })

    renderWithProviders(<Reports group={createAttendanceGroup()} />)

    expect(screen.getByText('Mock Report Table (1)')).toBeInTheDocument()
  })

  it.each(['absent', 'present', 'no_records'] as const)(
    'sends explicit clears when undoing a correction to an originally %s session',
    async (status) => {
      const row: RowData = {
        person_id: 'member-1',
        name: 'Alice',
        date: '2026-11-01',
        status,
        check_in_time: status === 'present' ? new Date('2026-11-01T08:00:00Z') : undefined,
        is_late: false,
        late_minutes: 0,
        visit_number: 2,
        notes: 'Reviewed',
        session: null
      }
      const update = vi.spyOn(attendanceManager, 'updateSession').mockResolvedValue(createAttendanceSession())
      mockUseReportData.mockReturnValue({
        members: [createAttendanceMember()],
        sessions: [],
        report: null,
        loading: false,
        error: null,
        attendanceTimeZone: 'UTC',
        generateReport: vi.fn()
      })
      mockUseReportTransform.mockReturnValue({
        groupedRows: { __all__: [row] },
        daysTracked: 1,
        allColumns: []
      })
      renderWithProviders(<Reports group={createAttendanceGroup()} />)
      fireEvent.click(screen.getByRole('button', { name: 'Correct attendance' }))
      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
      await waitFor(() => expect(update).toHaveBeenCalledTimes(2))
      expect(update.mock.calls[1]).toEqual([
        row.person_id,
        row.date,
        expect.objectContaining({
          status,
          check_in_time: row.check_in_time ?? null,
          check_out_time: null,
          visit_number: 2
        })
      ])
    }
  )

  it('keeps the undo action visible while the correction rollback is pending', async () => {
    vi.useFakeTimers()
    try {
      const row: RowData = {
        person_id: 'member-1',
        name: 'Alice',
        date: '2026-11-01',
        status: 'no_records',
        is_late: false,
        late_minutes: 0,
        notes: '',
        session: null
      }
      vi.spyOn(attendanceManager, 'updateSession')
        .mockResolvedValueOnce(createAttendanceSession())
        .mockReturnValueOnce(new Promise<ReturnType<typeof createAttendanceSession>>(() => {}))
      mockUseReportData.mockReturnValue({
        members: [createAttendanceMember()],
        sessions: [],
        report: null,
        loading: false,
        error: null,
        generateReport: vi.fn()
      })
      mockUseReportTransform.mockReturnValue({
        groupedRows: { __all__: [row] },
        daysTracked: 1,
        allColumns: []
      })
      renderWithProviders(<Reports group={createAttendanceGroup()} />)

      fireEvent.click(screen.getByRole('button', { name: 'Correct attendance' }))
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
      })
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      })
      expect(screen.getByRole('button', { name: 'Undoing…' })).toBeInTheDocument()

      await act(async () => {
        vi.advanceTimersByTime(5000)
      })

      expect(screen.getByRole('button', { name: 'Undoing…' })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the undo action visible and reports a failed correction rollback', async () => {
    const row: RowData = {
      person_id: 'member-1',
      name: 'Alice',
      date: '2026-11-01',
      status: 'no_records',
      is_late: false,
      late_minutes: 0,
      notes: '',
      session: null
    }
    const update = vi
      .spyOn(attendanceManager, 'updateSession')
      .mockResolvedValueOnce(createAttendanceSession())
      .mockRejectedValueOnce(new Error('Storage unavailable'))
    mockUseReportData.mockReturnValue({
      members: [createAttendanceMember()],
      sessions: [],
      report: null,
      loading: false,
      error: null,
      generateReport: vi.fn()
    })
    mockUseReportTransform.mockReturnValue({
      groupedRows: { __all__: [row] },
      daysTracked: 1,
      allColumns: []
    })
    renderWithProviders(<Reports group={createAttendanceGroup()} />)

    fireEvent.click(screen.getByRole('button', { name: 'Correct attendance' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not undo the correction. Storage unavailable. Try again.'
    )
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled()
    expect(update).toHaveBeenCalledTimes(2)
  })

  it('applies attendance timezone changes without remounting the report', () => {
    const members = [createAttendanceMember({ person_id: 'member-1', name: 'Alice' })]
    useGroupStore.setState({ members })
    useAttendanceStore.setState({ attendanceTimezone: 'Asia/Manila' })
    mockUseReportData.mockReturnValue({
      report: null,
      sessions: [],
      members,
      loading: false,
      error: null,
      attendanceTimeZone: 'Asia/Manila',
      generateReport: vi.fn()
    })
    mockUseReportTransform.mockReturnValue({
      groupedRows: { __all__: [{ person_id: 'member-1' }] },
      daysTracked: 7,
      allColumns: []
    })

    renderWithProviders(<Reports group={createAttendanceGroup()} />)
    expect(screen.getByTestId('report-timezone')).toHaveTextContent('Asia/Manila')

    act(() => {
      useAttendanceStore.setState({ attendanceTimezone: 'America/New_York' })
    })

    expect(screen.getByTestId('report-timezone')).toHaveTextContent('America/New_York')
  })

  it('emits days tracked and export handlers when report data is ready', async () => {
    vi.mocked(window.electronAPI.sync.getConfig).mockResolvedValue({
      ...createSyncConfig({ connected: true }),
      allowAutoExport: true,
      policyReady: true
    })
    const onDaysTrackedChange = vi.fn()
    const onExportHandlersReady = vi.fn()
    const members = [createAttendanceMember({ person_id: 'member-1', name: 'Alice' })]
    useGroupStore.setState({ members })
    mockUseReportData.mockReturnValue({
      report: null,
      sessions: [],
      members,
      loading: false,
      error: null,
      generateReport: vi.fn()
    })
    mockUseReportTransform.mockReturnValue({
      groupedRows: { __all__: [{ person_id: 'member-1' }] },
      daysTracked: 7,
      allColumns: [{ key: 'name', label: 'Name' }]
    })

    renderWithProviders(
      <Reports
        group={createAttendanceGroup()}
        onDaysTrackedChange={onDaysTrackedChange}
        onExportHandlersReady={onExportHandlersReady}
      />
    )

    expect(onDaysTrackedChange).toHaveBeenCalledWith(7, false)
    await waitFor(() =>
      expect(onExportHandlersReady.mock.calls.at(-1)?.[0]?.exportAllGroupsCSV).toEqual(expect.any(Function))
    )

    const handlers = onExportHandlersReady.mock.calls.at(-1)?.[0] as {
      exportCSV: () => void
      exportAllGroupsCSV: () => void
    }
    handlers.exportCSV()
    expect(mockExportReportToCSV).toHaveBeenCalled()

    act(() => {
      handlers.exportAllGroupsCSV()
    })
    const exportNowBtn = screen.getByRole('button', { name: /Export now/i })
    act(() => {
      fireEvent.click(exportNowBtn)
    })
    expect(mockExportAllGroupsReportToCSV).toHaveBeenCalled()
  })

  it('omits exportAllGroupsCSV for unpaired or Free plans while preserving current-group CSV export', async () => {
    vi.mocked(window.electronAPI.sync.getConfig).mockResolvedValue({
      ...createSyncConfig({ connected: true }),
      allowAutoExport: false,
      policyReady: true
    })
    const onExportHandlersReady = vi.fn()
    const members = [createAttendanceMember({ person_id: 'member-1', name: 'Alice' })]
    useGroupStore.setState({ members })
    mockUseReportData.mockReturnValue({
      report: null,
      sessions: [],
      members,
      loading: false,
      error: null,
      generateReport: vi.fn()
    })

    renderWithProviders(<Reports group={createAttendanceGroup()} onExportHandlersReady={onExportHandlersReady} />)

    await waitFor(() => expect(onExportHandlersReady).toHaveBeenCalled())
    const handlers = onExportHandlersReady.mock.calls.at(-1)?.[0] as {
      exportCSV: () => void
      exportAllGroupsCSV?: () => void
    }
    expect(handlers.exportCSV).toEqual(expect.any(Function))
    expect(handlers.exportAllGroupsCSV).toBeUndefined()
  })

  it.each([
    ['Single combined CSV', mockExportAllGroupsReportToCSV],
    ['Individual CSV files per group', mockExportAllGroupsReportToIndividualCSVs]
  ] as const)('keeps %s failures visible and allows retry', async (format, exporter) => {
    vi.mocked(window.electronAPI.sync.getConfig).mockResolvedValue({
      ...createSyncConfig({ connected: true }),
      allowAutoExport: true,
      policyReady: true
    })
    exporter.mockResolvedValueOnce({ success: false, error: new Error('Offline') })
    const members = [createAttendanceMember()]
    useGroupStore.setState({ members, groups: [createAttendanceGroup()] })
    mockUseReportData.mockReturnValue({
      report: null,
      sessions: [],
      members,
      loading: false,
      error: null,
      generateReport: vi.fn()
    })
    const ready = vi.fn()
    renderWithProviders(<Reports group={createAttendanceGroup()} onExportHandlersReady={ready} />)
    await waitFor(() => expect(ready.mock.calls.at(-1)?.[0]?.exportAllGroupsCSV).toEqual(expect.any(Function)))
    act(() => {
      ready.mock.calls.at(-1)![0].exportAllGroupsCSV()
    })
    fireEvent.click(screen.getByRole('button', { name: new RegExp(format) }))
    fireEvent.click(screen.getByRole('button', { name: /Export now/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not export the report')
    expect(screen.getByRole('button', { name: /Export now/i })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: /Export now/i }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /Export now/i })).not.toBeInTheDocument())
    expect(exporter).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows report errors above the content', () => {
    mockUseReportData.mockReturnValue({
      report: null,
      sessions: [],
      members: [],
      loading: false,
      error: 'Failed to generate report',
      generateReport: vi.fn()
    })

    renderWithProviders(<Reports group={createAttendanceGroup()} />)

    expect(screen.getByText('Failed to generate report')).toBeInTheDocument()
  })
})
