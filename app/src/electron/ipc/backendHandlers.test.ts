// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const { handlers, storeState } = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: unknown[]) => Promise<unknown>>,
  storeState: new Map<string, unknown>()
}))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (key: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers[key] = handler
    }
  }
}))
vi.mock('../backendService.js', () => ({
  backendService: { getUrl: () => 'http://127.0.0.1:8000', getToken: () => 'test-token' }
}))
vi.mock('../localBackendScope.js', () => ({
  withLocalBackendHeaders: (headers: Record<string, string>) => headers
}))
vi.mock('../persistentStore.js', () => ({
  persistentStore: { get: (key: string) => storeState.get(key) }
}))
import { registerBackendHandlers } from './backendHandlers'

beforeEach(() => {
  storeState.clear()
  vi.stubGlobal('fetch', vi.fn())
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
  registerBackendHandlers()
})
afterEach(() => vi.unstubAllGlobals())

it.each([
  ['{"detail":"Invalid upload"}', 'Invalid upload'],
  ['{"error":"Not allowed"}', 'Not allowed'],
  ['{"detail":[{"msg":"bad"}]}', 'HTTP 422: Unprocessable Entity'],
  ['null', 'HTTP 422: Unprocessable Entity'],
  ['not JSON', 'HTTP 422: Unprocessable Entity']
])('handles multipart failure body %s without unsafe property access', async (body, message) => {
  vi.mocked(fetch).mockResolvedValue(new Response(body, { status: 422, statusText: 'Unprocessable Entity' }))
  await expect(handlers['backend:post-multipart'](null, '/face/enroll', [])).rejects.toThrow(message)
})

it('blocks directory mutations when paired and kiosk directory management is disabled', async () => {
  storeState.set('sync.organizationId', 'org-1')
  storeState.set('sync.siteId', 'site-1')
  storeState.set('sync.deviceId', 'dev-1')
  storeState.set('sync.policy.allowKioskDirectoryManagement', false)

  await expect(handlers['backend:remove-person'](null, 'p-1')).rejects.toThrow(
    'Directory changes are managed in Facenox.'
  )
  await expect(handlers['backend:update-person'](null, 'p-1', 'p-2')).rejects.toThrow(
    'Directory changes are managed in Facenox.'
  )
  await expect(handlers['backend:clear-database'](null)).rejects.toThrow('Directory changes are managed in Facenox.')
  expect(fetch).not.toHaveBeenCalled()
})

it('allows directory mutations when policy permits or device is unpaired', async () => {
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }))
  await expect(handlers['backend:remove-person'](null, 'p-1')).resolves.toEqual({ success: true })

  storeState.set('sync.organizationId', 'org-1')
  storeState.set('sync.siteId', 'site-1')
  storeState.set('sync.deviceId', 'dev-1')
  storeState.set('sync.policy.allowKioskDirectoryManagement', true)
  vi.mocked(fetch).mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 200 }))
  await expect(handlers['backend:remove-person'](null, 'p-1')).resolves.toEqual({ success: true })
})
