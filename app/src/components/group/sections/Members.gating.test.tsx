import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Members } from './Members'
import { attendanceManager } from '@/services'
import { refreshCloudSyncConfig } from '@/services/cloudSyncState'
import { useGroupStore } from '@/components/group/stores'
import { useAttendanceStore } from '@/components/main/stores'
import { createAttendanceGroup, createAttendanceMember } from '@/test/fixtures/attendance'
import { createSyncConfig } from '@/test/mocks/electron'
import { renderWithProviders } from '@/test/utils/renderWithProviders'

describe('Members directory policy gating', () => {
  const group = createAttendanceGroup({ id: 'group-1', name: 'Engineering' })
  const enrolledMember = createAttendanceMember({
    person_id: 'p-1',
    name: 'Alice Reyes',
    group_id: 'group-1',
    has_face_data: true
  })
  const unenrolledMember = createAttendanceMember({
    person_id: 'p-2',
    name: 'Bob Santos',
    group_id: 'group-1',
    has_face_data: false
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(window.electronAPI.sync.getConfig).mockResolvedValue({
      ...createSyncConfig({ connected: true, allowKioskDirectoryManagement: true }),
      policyReady: true
    })
  })

  it('hides destructive member actions and bulk remove when kiosk directory management is locked, while preserving enrollment', async () => {
    vi.mocked(window.electronAPI.sync.getConfig).mockResolvedValue({
      ...createSyncConfig({ connected: true }),
      allowKioskDirectoryManagement: false,
      policyReady: true
    })

    renderWithProviders(
      <Members
        group={group}
        members={[enrolledMember, unenrolledMember]}
        onMembersChange={vi.fn()}
        onEdit={vi.fn()}
        onAdd={vi.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.getByText('Alice Reyes')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Re-enroll member' })).toBeInTheDocument()
    })

    expect(screen.queryByRole('button', { name: 'Edit member' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove enrollment' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove member' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Enroll' })).toBeInTheDocument()

    // Select all -> Bulk Enroll stays available, Bulk Remove does not
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect(await screen.findByText('2 selected')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove (2)' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Enroll' })).toBeInTheDocument()
  })

  it('re-renders MemberRow immediately when directory policy flips from unlocked to locked', async () => {
    vi.mocked(window.electronAPI.sync.getConfig).mockResolvedValue({
      ...createSyncConfig({ connected: true }),
      allowKioskDirectoryManagement: true,
      policyReady: true
    })

    renderWithProviders(
      <Members group={group} members={[enrolledMember]} onMembersChange={vi.fn()} onEdit={vi.fn()} onAdd={vi.fn()} />
    )

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Edit member' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Remove enrollment' })).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Remove member' })).toBeInTheDocument()
    })

    vi.mocked(window.electronAPI.sync.getConfig).mockResolvedValue({
      ...createSyncConfig({ connected: true }),
      allowKioskDirectoryManagement: false,
      policyReady: true
    })
    await refreshCloudSyncConfig()

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Edit member' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Remove enrollment' })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Remove member' })).not.toBeInTheDocument()
    })

    expect(screen.getByRole('button', { name: 'Re-enroll member' })).toBeInTheDocument()
  })

  it('clears hidden selections when filtering and never offers bulk removal for unseen rows', async () => {
    const alice = createAttendanceMember({ person_id: 'p-1', name: 'Alice Reyes', group_id: 'group-1' })
    const bob = createAttendanceMember({ person_id: 'p-2', name: 'Bob Santos', group_id: 'group-1' })
    const onMembersChange = vi.fn()
    const { rerender } = renderWithProviders(
      <Members group={group} members={[alice, bob]} onMembersChange={onMembersChange} />
    )

    const search = await screen.findByPlaceholderText('Search name or role…')
    fireEvent.change(search, { target: { value: 'Alice' } })
    fireEvent.click(await screen.findByRole('button', { name: 'Select all' }))
    expect(await screen.findByText('1 selected')).toBeInTheDocument()

    rerender(
      <Members group={group} members={[{ ...alice, name: 'Zed Reyes' }, bob]} onMembersChange={onMembersChange} />
    )
    const refreshedSearch = await screen.findByPlaceholderText('Search name or role…')
    fireEvent.change(refreshedSearch, { target: { value: 'Bob' } })
    fireEvent.click(await screen.findByText('Bob Santos'))

    expect(await screen.findByText('1 selected')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Remove$/ })).not.toBeInTheDocument()
    expect(onMembersChange).not.toHaveBeenCalled()
  })

  it('reports partial bulk-removal failures and restores failed members', async () => {
    const alice = createAttendanceMember({ person_id: 'p-1', name: 'Alice Reyes', group_id: 'group-1' })
    const bob = createAttendanceMember({ person_id: 'p-2', name: 'Bob Santos', group_id: 'group-1' })
    const members = [alice, bob]
    const onMembersChange = vi.fn()
    useGroupStore.setState({ members })
    useAttendanceStore.setState({ groupMembers: members })
    vi.spyOn(attendanceManager, 'removeMembersBulk').mockResolvedValue({
      success_count: 1,
      error_count: 1,
      errors: [{ person_id: 'p-2', error: 'Bob could not be removed.' }]
    })
    await refreshCloudSyncConfig()
    renderWithProviders(<Members group={group} members={members} onMembersChange={onMembersChange} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Select all' }))
    expect(await screen.findByText('2 selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Remove$/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove (2)' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Some members could not be removed: Bob could not be removed.'
    )
    expect(attendanceManager.removeMembersBulk).toHaveBeenCalledWith(['p-1', 'p-2'])
    expect(useGroupStore.getState().members).toEqual([bob])
    expect(useAttendanceStore.getState().groupMembers).toEqual([bob])
    expect(onMembersChange).toHaveBeenCalledOnce()
  })

  it('shows an error and restores the member when removal is not confirmed', async () => {
    const onMembersChange = vi.fn()
    useGroupStore.setState({ members: [enrolledMember] })
    useAttendanceStore.setState({ groupMembers: [enrolledMember] })
    vi.spyOn(attendanceManager, 'removeMember').mockResolvedValue(false)
    await refreshCloudSyncConfig()
    renderWithProviders(<Members group={group} members={[enrolledMember]} onMembersChange={onMembersChange} />)

    fireEvent.click(await screen.findByRole('button', { name: 'Remove member' }))
    const confirmButtons = await screen.findAllByRole('button', { name: 'Remove member' })
    fireEvent.click(confirmButtons[confirmButtons.length - 1])

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not remove Alice Reyes.')
    expect(useGroupStore.getState().members).toEqual([enrolledMember])
    expect(useAttendanceStore.getState().groupMembers).toEqual([enrolledMember])
    expect(onMembersChange).not.toHaveBeenCalled()
  })

  it('hides the empty-state Add member CTA when directory management is locked', async () => {
    vi.mocked(window.electronAPI.sync.getConfig).mockResolvedValue({
      ...createSyncConfig({ connected: true }),
      allowKioskDirectoryManagement: false,
      policyReady: true
    })

    renderWithProviders(
      <Members group={group} members={[]} onMembersChange={vi.fn()} onEdit={vi.fn()} onAdd={vi.fn()} />
    )

    await waitFor(() => {
      expect(
        screen.getByText('Add and remove members from the web dashboard to manage this group.')
      ).toBeInTheDocument()
    })

    expect(screen.queryByRole('button', { name: 'Add member' })).not.toBeInTheDocument()
  })
})
