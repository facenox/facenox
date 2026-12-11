import type { HTMLAttributes, ReactNode } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAttendanceGroup, createAttendanceMember } from '@/test/fixtures'
import { attendanceManager, backendService } from '@/services'
import { CameraQueue } from './CameraQueue'

vi.mock('@/services', () => ({
  attendanceManager: { enrollFaceForGroupPerson: vi.fn() },
  backendService: { detectFaces: vi.fn() },
  persistentSettings: {
    getUIState: vi.fn(async () => ({})),
    setUIState: vi.fn(async () => {})
  }
}))
vi.mock('@/components/shared', async () => ({
  Tooltip: (await import('@/components/shared/Tooltip')).Tooltip,
  Dropdown: () => null
}))
vi.mock('framer-motion', () => ({
  AnimatePresence: ({ children }: { children: ReactNode }) => children,
  motion: {
    div: ({ children, className, role }: HTMLAttributes<HTMLDivElement>) => (
      <div className={className} role={role}>
        {children}
      </div>
    )
  }
}))

function setup(members = [createAttendanceMember({ person_id: 'member-1', name: 'Alice' })]) {
  const track = { onended: null as (() => void) | null, stop: vi.fn() }
  const stream = {
    getTracks: () => [track],
    getVideoTracks: () => [track]
  } as unknown as MediaStream
  const getUserMedia = vi.fn(async () => stream)
  vi.stubGlobal('navigator', {
    mediaDevices: {
      enumerateDevices: async () => [{ deviceId: 'camera-1', kind: 'videoinput' }],
      getUserMedia
    }
  })

  const view = render(
    <CameraQueue
      group={createAttendanceGroup()}
      members={members}
      preselectedIds={members.map((member) => member.person_id)}
      onRefresh={vi.fn()}
      onClose={vi.fn()}
    />
  )
  const video = view.container.querySelector('video')!
  Object.defineProperties(video, {
    videoWidth: { configurable: true, value: 640 },
    videoHeight: { configurable: true, value: 480 },
    paused: { configurable: true, value: false }
  })
  video.play = vi.fn(async () => {})
  video.pause = vi.fn()
  video.srcObject = null
  return { ...view, video, track, stream, getUserMedia }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('ignores queue shortcuts while a capture is in flight', async () => {
  const members = [
    createAttendanceMember({ person_id: 'member-1', name: 'Alice' }),
    createAttendanceMember({ person_id: 'member-2', name: 'Bob' })
  ]
  setup(members)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  const canvasContext = { scale: vi.fn(), drawImage: vi.fn() } as unknown as CanvasRenderingContext2D
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(canvasContext)
  vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,AA==')
  vi.mocked(backendService.detectFaces).mockResolvedValue({
    faces: [
      {
        confidence: 0.99,
        bbox: [0, 0, 10, 10],
        landmarks_5: [
          [1, 1],
          [2, 2],
          [3, 3],
          [4, 4],
          [5, 5]
        ]
      }
    ]
  } as never)

  let resolveEnrollment!: (result: { success: boolean }) => void
  const enrollment = new Promise<{ success: boolean }>((resolve) => {
    resolveEnrollment = resolve
  })
  vi.mocked(attendanceManager.enrollFaceForGroupPerson).mockReturnValueOnce(enrollment as never)

  await act(async () => {
    await vi.advanceTimersByTimeAsync(100)
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Capture photo' }))
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(attendanceManager.enrollFaceForGroupPerson).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Next member' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'Retake' })).toBeDisabled()

  fireEvent.keyDown(window, { key: 'ArrowRight' })
  fireEvent.keyDown(window, { key: 's' })

  expect(screen.getByText('Queue (1 of 2)')).toBeInTheDocument()
  expect(screen.queryByText('Skipped')).not.toBeInTheDocument()

  await act(async () => {
    resolveEnrollment({ success: true })
    await enrollment
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000)
  })

  expect(screen.getByText('Queue (2 of 2)')).toBeInTheDocument()
  expect(screen.getByText('Bob')).toBeInTheDocument()
  expect(screen.queryByText('Skipped')).not.toBeInTheDocument()
})

it.each(['permission', 'disconnect'])('keeps a %s error visible until the operator retries', async (failure) => {
  const { getUserMedia, track } = setup()
  if (failure === 'permission') {
    getUserMedia.mockRejectedValueOnce(Object.assign(new Error('Denied'), { name: 'NotAllowedError' }))
  }
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100)
  })
  if (failure === 'disconnect') act(() => track.onended?.())
  expect(screen.getByRole('alert')).toHaveTextContent(
    failure === 'permission' ? 'Camera permission was denied' : 'Active camera disconnected'
  )
  await act(async () => {
    await vi.advanceTimersByTimeAsync(15_000)
  })
  expect(getUserMedia).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: 'Retry camera' })).toBeVisible()
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Retry camera' }))
  })
  expect(getUserMedia).toHaveBeenCalledTimes(2)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Capture photo' })).toBeEnabled()
})
