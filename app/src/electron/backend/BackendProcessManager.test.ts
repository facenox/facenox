// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { BackendProcessManager, type BackendConfig, type BackendStatus } from './BackendProcessManager.js'

type ChildProcessStub = {
  pid?: number
  exitCode: number | null
  signalCode: NodeJS.Signals | null
}

type ManagerInternals = {
  process: ChildProcessStub | null
  findListeningPid: () => Promise<number | null>
  terminatePid: (pid: number) => Promise<void>
  terminatePidSync: (pid: number) => void
}

vi.mock('electron', () => ({
  app: {
    getAppPath: vi.fn(() => '/facenox/app')
  }
}))
vi.mock('../util.js', () => ({ default: () => false }))
vi.mock('../paths.js', () => ({
  getDataDirectory: vi.fn(() => '/facenox/data'),
  getLegacyDataDirectory: vi.fn(() => '/facenox/legacy-data'),
  getLogDirectory: vi.fn(() => '/facenox/logs')
}))

const config: BackendConfig = {
  port: 7400,
  host: '127.0.0.1',
  timeout: 1000,
  maxRetries: 1,
  healthCheckInterval: 1000
}

function createManager() {
  const status: BackendStatus = { isRunning: false, port: config.port }
  const manager = new BackendProcessManager({ ...config }, status)
  return { manager, status, internals: manager as unknown as ManagerInternals }
}

describe('BackendProcessManager process ownership', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('reports a port collision without terminating the unverified listener', async () => {
    const { manager, status, internals } = createManager()
    vi.spyOn(internals, 'findListeningPid').mockResolvedValue(4280)
    const terminate = vi.spyOn(internals, 'terminatePid').mockResolvedValue()

    await expect(manager.start()).rejects.toThrow('The Facenox backend port 7400 is already in use (process ID 4280).')

    expect(status.error).toContain('Close the application using that port')
    expect(terminate).not.toHaveBeenCalled()
  })

  it('does not stop a process merely because it is listening on the configured port', async () => {
    const { manager, internals } = createManager()
    const findListener = vi.spyOn(internals, 'findListeningPid').mockResolvedValue(4280)
    const terminate = vi.spyOn(internals, 'terminatePid').mockResolvedValue()

    await manager.stop()

    expect(findListener).not.toHaveBeenCalled()
    expect(terminate).not.toHaveBeenCalled()
  })

  it('does not synchronously stop a process merely because it is listening on the configured port', () => {
    const { manager, internals } = createManager()
    const findListener = vi.spyOn(internals, 'findListeningPid').mockResolvedValue(4280)
    const terminate = vi.spyOn(internals, 'terminatePidSync').mockImplementation(() => undefined)

    manager.killSync()

    expect(findListener).not.toHaveBeenCalled()
    expect(terminate).not.toHaveBeenCalled()
  })

  it('still stops the child process owned by this manager', async () => {
    const { manager, internals } = createManager()
    internals.process = { pid: 5123, exitCode: null, signalCode: null }
    const terminate = vi.spyOn(internals, 'terminatePid').mockResolvedValue()

    await manager.stop()

    expect(terminate).toHaveBeenCalledExactlyOnceWith(5123)
  })

  it('still synchronously stops the child process owned by this manager', () => {
    const { manager, internals } = createManager()
    internals.process = { pid: 5123, exitCode: null, signalCode: null }
    const terminate = vi.spyOn(internals, 'terminatePidSync').mockImplementation(() => undefined)

    manager.killSync()

    expect(terminate).toHaveBeenCalledExactlyOnceWith(5123)
  })
})
