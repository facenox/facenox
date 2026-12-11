import type { ReactNode } from 'react'
import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createAttendanceGroup } from '@/test/fixtures'
import { ManualEntryModal } from './ManualEntryModal'

const { manager } = vi.hoisted(() => ({
  manager: {
    getMembers: vi.fn(),
    getGroupPersons: vi.fn()
  }
}))

vi.mock('@/services/AttendanceManager', () => ({ attendanceManager: manager }))
vi.mock('@/components/common', () => ({
  ErrorMessage: () => null,
  Modal: ({ isOpen, children }: { isOpen: boolean; children: ReactNode }) => (isOpen ? <div>{children}</div> : null)
}))
vi.mock('@/components/shared', () => ({
  InfoPopover: () => null,
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>
}))

describe('ManualEntryModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    manager.getMembers.mockResolvedValue([])
    manager.getGroupPersons.mockResolvedValue([])
  })

  it('does not fetch group persons while closed, then fetches once when opened', async () => {
    const props = {
      isOpen: false,
      onClose: vi.fn(),
      onSuccess: vi.fn(),
      members: [],
      presentPersonIds: new Set<string>(),
      currentGroup: createAttendanceGroup({ id: 'group-1' })
    }
    const { rerender } = render(<ManualEntryModal {...props} />)

    expect(manager.getGroupPersons).not.toHaveBeenCalled()

    rerender(<ManualEntryModal {...props} isOpen />)
    await waitFor(() => expect(manager.getGroupPersons).toHaveBeenCalledTimes(1))
    expect(manager.getGroupPersons).toHaveBeenCalledWith('group-1')
  })
})
