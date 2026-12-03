import { useCallback, useEffect } from 'react'
import { useCameraStore, useUIStore } from '@/components/main/stores'

interface UseVideoStreamOptions {
  videoRef: React.RefObject<HTMLVideoElement | null>
  canvasRef: React.RefObject<HTMLCanvasElement | null>
  isStreamingRef: React.MutableRefObject<boolean>
  isScanningRef: React.MutableRefObject<boolean>
  videoRectRef: React.MutableRefObject<DOMRect | null>
  lastVideoRectUpdateRef: React.MutableRefObject<number>
  isStartingRef: React.MutableRefObject<boolean>
  onDeviceDisconnected?: () => void
}

export function useVideoStream(options: UseVideoStreamOptions) {
  const {
    videoRef,
    canvasRef,
    isStreamingRef,
    isScanningRef,
    videoRectRef,
    lastVideoRectUpdateRef,
    isStartingRef,
    onDeviceDisconnected
  } = options

  const { cameraDevices, selectedCamera, setCameraDevices, setSelectedCamera, setIsStreaming, setCameraActive } =
    useCameraStore()
  const { setError } = useUIStore()

  useEffect(() => {
    const video = videoRef.current
    if (!video) return

    const checkVideoState = () => {
      const hasStream = video.srcObject !== null
      const isPlaying = !video.paused && !video.ended && video.readyState > 2
      const shouldBeActive = hasStream && isPlaying

      const prevActive = useCameraStore.getState().cameraActive
      if (prevActive !== shouldBeActive) {
        if (shouldBeActive && !isStreamingRef.current) {
          isStreamingRef.current = true
          setIsStreaming(true)
        } else if (!shouldBeActive && isStreamingRef.current) {
          if (isStartingRef.current) {
            return
          }
          isStreamingRef.current = false
          setIsStreaming(false)
          isScanningRef.current = false
        }
        setCameraActive(shouldBeActive)
      }
    }

    checkVideoState()
    const events = ['loadedmetadata', 'play', 'pause', 'ended', 'emptied']
    events.forEach((event) => {
      video.addEventListener(event, checkVideoState)
    })
    const interval = setInterval(checkVideoState, 200)

    const resizeObserver = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        if (video && videoRectRef.current) {
          videoRectRef.current = video.getBoundingClientRect()
          lastVideoRectUpdateRef.current = Date.now()
        }
      })
    })
    resizeObserver.observe(video)

    return () => {
      events.forEach((event) => {
        video.removeEventListener(event, checkVideoState)
      })
      clearInterval(interval)
      resizeObserver.disconnect()
    }
  }, [
    isScanningRef,
    isStartingRef,
    isStreamingRef,
    lastVideoRectUpdateRef,
    setCameraActive,
    setIsStreaming,
    videoRectRef,
    videoRef
  ])

  const captureFrame = useCallback((): Promise<ArrayBuffer | null> => {
    const video = videoRef.current
    const canvas = canvasRef.current

    if (!video || !canvas) {
      return Promise.resolve(null)
    }

    if (video.videoWidth === 0 || video.videoHeight === 0) {
      return Promise.resolve(null)
    }

    const ctx = canvas.getContext('2d', {
      alpha: false,
      willReadFrequently: false
    })
    if (!ctx) {
      return Promise.resolve(null)
    }

    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
      canvas.width = video.videoWidth
      canvas.height = video.videoHeight
    }

    return new Promise((resolve) => {
      try {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
        canvas.toBlob(
          (blob) => {
            if (!blob) {
              resolve(null)
              return
            }
            blob
              .arrayBuffer()
              .then(resolve)
              .catch(() => {
                resolve(null)
              })
          },
          'image/jpeg',
          0.9
        )
      } catch {
        resolve(null)
      }
    })
  }, [videoRef, canvasRef])

  const getCameraDevices = useCallback(async (): Promise<MediaDeviceInfo[]> => {
    try {
      const devices = await navigator.mediaDevices.enumerateDevices()
      const videoDevices = devices.filter((device) => device.kind === 'videoinput')
      setCameraDevices(videoDevices)
      return videoDevices
    } catch {
      setError('Unable to detect cameras. Ensure a camera is connected.')
      return []
    }
  }, [setError, setCameraDevices])

  useEffect(() => {
    getCameraDevices()

    // Respond to hardware changes (plugging/unplugging extra cameras)
    const handleDeviceChange = async () => {
      const refreshedDevices = await getCameraDevices()

      const activeCameraId = useCameraStore.getState().selectedCamera
      const isStreaming = useCameraStore.getState().isStreaming

      if (isStreaming && activeCameraId) {
        const stillExists = refreshedDevices.some((device) => device.deviceId === activeCameraId)
        if (!stillExists) {
          setError('Active camera disconnected. Select a different camera or reconnect the device.')

          if (onDeviceDisconnected) {
            onDeviceDisconnected()
          } else {
            useCameraStore.setState({ isStreaming: false, cameraActive: false })
          }
          return
        }
      }

      if (refreshedDevices.length > 0) {
        const hasValidSelection = Boolean(activeCameraId && refreshedDevices.some((d) => d.deviceId === activeCameraId))
        if (!hasValidSelection) {
          const firstValid = refreshedDevices.find((d) => d.deviceId && d.deviceId.trim() !== '')
          if (firstValid) {
            setSelectedCamera(firstValid.deviceId)
          }
        }

        const currentError = useUIStore.getState().error
        if (
          currentError &&
          (currentError.includes('camera disconnected') ||
            currentError.includes('No camera detected') ||
            currentError.includes('Unable to detect cameras'))
        ) {
          setError(null)
        }
      }
    }

    navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange)
    return () => {
      navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange)
    }
  }, [getCameraDevices, onDeviceDisconnected, setError, setSelectedCamera])

  return {
    cameraDevices,
    selectedCamera,
    setSelectedCamera,
    captureFrame,
    getCameraDevices
  }
}
