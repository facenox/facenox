import type { HTMLAttributes, ReactNode } from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createAttendanceGroup, createAttendanceMember } from '@/test/fixtures'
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

function setup() {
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
      members={[createAttendanceMember({ person_id: 'member-1', name: 'Alice' })]}
      preselectedIds={['member-1']}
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
