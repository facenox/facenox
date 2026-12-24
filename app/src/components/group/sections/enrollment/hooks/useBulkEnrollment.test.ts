import { renderHook, act } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { useBulkEnrollment } from './useBulkEnrollment'
import { attendanceManager } from '@/services/AttendanceManager'
import type { AttendanceGroup, AttendanceMember } from '@/types/recognition'

vi.mock('@/services/AttendanceManager', () => ({
  attendanceManager: {
    bulkDetectFaces: vi.fn(),
    bulkEnrollFaces: vi.fn(),
    addMember: vi.fn()
  }
}))

vi.mock('@/utils/imageHelpers', () => {
  let nextId = 0
  return {
    makeId: () => `mock-face-${++nextId}`,
    readFileAsDataUrl: () => Promise.resolve('data:image/jpeg;base64,mock')
  }
})

const mockGroup: AttendanceGroup = {
  id: 'group-1',
  name: 'Class 10-A',
  created_at: new Date('2026-10-08T00:00:00Z'),
  is_active: true,
  settings: {}
}

const mockMembers: AttendanceMember[] = [
  {
    id: 'mem-1',
    person_id: 'person-juan',
    name: 'Juan Dela Cruz',
    role: 'Student',
    group_id: 'group-1',
    joined_at: new Date('2026-10-08T00:00:00Z'),
    is_active: true
  }
]
describe('useBulkEnrollment', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    class MockImage {
      _src = ''
      onload: (() => void) | null = null
      width = 100
      height = 100
      set src(val: string) {
        this._src = val
        setTimeout(() => this.onload?.(), 0)
      }
      get src() {
        return this._src
      }
    }
    // @ts-expect-error Mocking Image for JSDOM
    global.Image = MockImage
  })

  it('auto-matches filename with existing member if name matches', async () => {
    const file = new File(['test'], 'Juan_Dela_Cruz.jpg', { type: 'image/jpeg' })

    vi.mocked(attendanceManager.bulkDetectFaces).mockResolvedValueOnce({
      success: true,
      group_id: 'group-1',
      total_images: 1,
      results: [
        {
          image_id: 'image_0',
          success: true,
          faces: [
            {
              bbox: [10, 10, 100, 100],
              confidence: 0.98,
              landmarks_5: [[10, 10]],
              quality_score: 95,
              is_acceptable: true,
              suggestions: []
            }
          ]
        }
      ]
    })

    const { result } = renderHook(() => useBulkEnrollment(mockGroup, mockMembers))

    await act(async () => {
      const fileList = {
        0: file,
        length: 1,
        item: () => file
      } as unknown as FileList

      await result.current.handleFilesSelected(fileList)
    })

    expect(result.current.detectedFaces.length).toBe(1)
    const detected = result.current.detectedFaces[0]
    expect(detected?.assignedPersonId).toBe('person-juan')
    expect(detected?.isAutoMatched).toBe(true)
    expect(detected?.isNewMember).toBe(false)
  })

  it('marks face as isNewMember if filename has no existing member match', async () => {
    const file = new File(['test'], 'Maria_Santos.jpg', { type: 'image/jpeg' })

    vi.mocked(attendanceManager.bulkDetectFaces).mockResolvedValueOnce({
      success: true,
      group_id: 'group-1',
      total_images: 1,
      results: [
        {
          image_id: 'image_0',
          success: true,
          faces: [
            {
              bbox: [10, 10, 100, 100],
              confidence: 0.95,
              landmarks_5: [[10, 10]],
              quality_score: 90,
              is_acceptable: true,
              suggestions: []
            }
          ]
        }
      ]
    })

    const { result } = renderHook(() => useBulkEnrollment(mockGroup, mockMembers))

    await act(async () => {
      const fileList = {
        0: file,
        length: 1,
        item: () => file
      } as unknown as FileList

      await result.current.handleFilesSelected(fileList)
    })

    expect(result.current.detectedFaces.length).toBe(1)
    const detected = result.current.detectedFaces[0]
    expect(detected?.assignedPersonId).toBeNull()
    expect(detected?.isNewMember).toBe(true)
    expect(detected?.customMemberName).toBe('Maria Santos')
  })

  it('shows member-creation failures when no face can be enrolled', async () => {
    const file = new File(['photo'], 'Maria_Santos.jpg', { type: 'image/jpeg' })
    vi.mocked(attendanceManager.bulkDetectFaces).mockResolvedValueOnce({
      success: true,
      group_id: mockGroup.id,
      total_images: 1,
      results: [
        {
          image_id: 'image_0',
          success: true,
          faces: [
            {
              bbox: [10, 10, 60, 60],
              confidence: 0.98,
              landmarks_5: [[15, 15]],
              quality_score: 95,
              is_acceptable: true,
              suggestions: []
            }
          ]
        }
      ]
    })
    vi.mocked(attendanceManager.addMember).mockRejectedValueOnce(new Error('Directory unavailable'))

    const { result } = renderHook(() => useBulkEnrollment(mockGroup, mockMembers))
    await act(async () => result.current.handleFilesSelected([file] as unknown as FileList))
    await act(async () => result.current.handleBulkEnroll())

    expect(result.current.enrollmentResults).toEqual([
      expect.objectContaining({
        memberName: 'Maria Santos',
        success: false,
        error: 'Could not add member: Directory unavailable'
      })
    ])
    expect(attendanceManager.bulkEnrollFaces).not.toHaveBeenCalled()
  })

  it('includes failed member creation alongside successfully enrolled faces', async () => {
    const files = [
      new File(['first'], 'Maria_Santos.jpg', { type: 'image/jpeg' }),
      new File(['second'], 'Ana_Garcia.jpg', { type: 'image/jpeg' })
    ]
    const detectedFace = {
      bbox: [10, 10, 60, 60] as [number, number, number, number],
      confidence: 0.98,
      landmarks_5: [[15, 15]],
      quality_score: 95,
      is_acceptable: true,
      suggestions: []
    }
    vi.mocked(attendanceManager.bulkDetectFaces).mockResolvedValueOnce({
      success: true,
      group_id: mockGroup.id,
      total_images: 2,
      results: files.map((_, index) => ({
        image_id: `image_${index}`,
        success: true,
        faces: [detectedFace]
      }))
    })
    vi.mocked(attendanceManager.addMember)
      .mockRejectedValueOnce(new Error('Directory unavailable'))
      .mockResolvedValueOnce({
        ...mockMembers[0],
        id: 'member-new',
        person_id: 'person-new',
        name: 'Ana Garcia'
      })
    vi.mocked(attendanceManager.bulkEnrollFaces).mockResolvedValueOnce({
      success: true,
      group_id: mockGroup.id,
      success_count: 1,
      failed_count: 0,
      results: [{ index: 0, person_id: 'person-new', member_name: 'Ana Garcia', success: true }]
    })

    const { result } = renderHook(() => useBulkEnrollment(mockGroup, mockMembers))
    await act(async () => result.current.handleFilesSelected(files as unknown as FileList))
    await act(async () => result.current.handleBulkEnroll())

    expect(result.current.enrollmentResults).toEqual([
      expect.objectContaining({
        memberName: 'Maria Santos',
        success: false,
        error: expect.stringContaining('Directory unavailable')
      }),
      expect.objectContaining({ memberName: 'Ana Garcia', success: true })
    ])
  })

  it('indexes the uploaded subset so repeated filenames and shared photos stay distinct', async () => {
    const files = [
      new File(['unused'], 'unused.jpg', { type: 'image/jpeg' }),
      new File(['first'], 'photo.jpg', { type: 'image/jpeg' }),
      new File(['second'], 'photo.jpg', { type: 'image/jpeg' })
    ]
    const face = {
      bbox: [10, 10, 60, 60] as [number, number, number, number],
      confidence: 0.98,
      landmarks_5: [
        [15, 15],
        [45, 15],
        [30, 30],
        [20, 45],
        [40, 45]
      ],
      quality_score: 95,
      is_acceptable: true,
      suggestions: []
    }
    vi.mocked(attendanceManager.bulkDetectFaces).mockResolvedValueOnce({
      success: true,
      group_id: mockGroup.id,
      total_images: 3,
      results: [
        { image_id: 'image_0', success: true, faces: [face] },
        { image_id: 'image_1', success: true, faces: [face, face] },
        { image_id: 'image_2', success: true, faces: [face] }
      ]
    })
    vi.mocked(attendanceManager.bulkEnrollFaces).mockResolvedValueOnce({
      success: true,
      group_id: mockGroup.id,
      success_count: 3,
      failed_count: 0,
      results: []
    })
    const { result } = renderHook(() => useBulkEnrollment(mockGroup, mockMembers))
    await act(async () => {
      await result.current.handleFilesSelected(files as unknown as FileList)
    })
    const faces = result.current.detectedFaces
    act(() => {
      result.current.handleUnassign(faces[0].faceId)
      result.current.handleAssignMember(faces[1].faceId, 'one')
      result.current.handleAssignMember(faces[2].faceId, 'two')
      result.current.handleAssignMember(faces[3].faceId, 'three')
    })
    await act(async () => {
      await result.current.handleBulkEnroll()
    })

    expect(attendanceManager.addMember).not.toHaveBeenCalled()
    expect(attendanceManager.bulkEnrollFaces).toHaveBeenCalledWith(
      mockGroup.id,
      [
        expect.objectContaining({ person_id: 'one', image_index: 0 }),
        expect.objectContaining({ person_id: 'two', image_index: 0 }),
        expect.objectContaining({ person_id: 'three', image_index: 1 })
      ],
      [
        { file: files[1], filename: 'photo.jpg' },
        { file: files[2], filename: 'photo.jpg' }
      ]
    )
  })
})
