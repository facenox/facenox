// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { disk, cryptoMock, paths } = vi.hoisted(() => ({
  disk: {} as Record<string, unknown>,
  paths: { dir: '' },
  cryptoMock: {
    isAsyncEncryptionAvailable: vi.fn(async () => true),
    getSelectedStorageBackend: vi.fn(() => 'gnome_libsecret'),
    encryptStringAsync: vi.fn(async (value: string) => Buffer.from(`encrypted:${value}`)),
    decryptStringAsync: vi.fn(async (value: Buffer) => ({
      result: value.toString().replace(/^encrypted:/, ''),
      shouldReEncrypt: false
    }))
  }
}))
vi.mock('electron', () => ({ safeStorage: cryptoMock, app: { getPath: () => paths.dir } }))
vi.mock('./util.js', () => ({ default: () => false }))
vi.mock('electron-store', () => ({
  default: class {
    get(key: string) {
      return disk[key]
    }
    set(key: string, value: unknown) {
      disk[key] = value
    }
    delete(key: string) {
      delete disk[key]
    }
    clear() {
      for (const key of Object.keys(disk)) delete disk[key]
    }
    get store() {
      return disk
    }
  }
}))
import { clearSecret, getSecret, persistentStore, setSecret } from './persistentStore'
beforeEach(() => {
  paths.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'facenox-store-test-'))
  for (const key of Object.keys(disk)) delete disk[key]
  cryptoMock.isAsyncEncryptionAvailable.mockResolvedValue(true)
  cryptoMock.getSelectedStorageBackend.mockReturnValue('gnome_libsecret')
  cryptoMock.encryptStringAsync.mockImplementation(async (value: string) => Buffer.from(`encrypted:${value}`))
  cryptoMock.decryptStringAsync.mockImplementation(async (value: Buffer) => ({
    result: value.toString().replace(/^encrypted:/, ''),
    shouldReEncrypt: false
  }))
})
it('uses only async safeStorage APIs to encrypt credentials and decrypt on main-process reads', async () => {
  await setSecret('sync.deviceToken', 'token')
  expect(disk['sync.deviceToken']).toMatch(/^os:v1:/)
  expect(disk['sync.deviceToken']).not.toBe('token')
  await expect(getSecret('sync.deviceToken')).resolves.toBe('token')
  expect(cryptoMock.encryptStringAsync).toHaveBeenCalledWith('token')
  expect(cryptoMock.decryptStringAsync).toHaveBeenCalledOnce()
})
it('decrypts existing synchronous-API os:v1 ciphertext with the async API', async () => {
  disk['sync.deviceToken'] = `os:v1:${Buffer.from('encrypted:beta-28-token').toString('base64')}`
  await expect(getSecret('sync.deviceToken')).resolves.toBe('beta-28-token')
  expect(disk['sync.deviceToken']).toContain(Buffer.from('encrypted:beta-28-token').toString('base64'))
})
it('honors Electron’s decrypt result when the safe-storage key requests re-encryption', async () => {
  disk['sync.deviceToken'] = `os:v1:${Buffer.from('old-ciphertext').toString('base64')}`
  cryptoMock.decryptStringAsync
    .mockResolvedValueOnce({ result: 'first-result', shouldReEncrypt: true })
    .mockResolvedValueOnce({ result: 'rotated-result', shouldReEncrypt: false })
  await expect(getSecret('sync.deviceToken')).resolves.toBe('rotated-result')
  expect(cryptoMock.decryptStringAsync).toHaveBeenCalledTimes(2)
})
it('keeps encrypted credentials intact when async system-store decryption fails', async () => {
  await setSecret('sync.deviceToken', 'token')
  const encrypted = disk['sync.deviceToken']
  cryptoMock.decryptStringAsync.mockRejectedValueOnce(new Error('Keyring unavailable'))
  await expect(getSecret('sync.deviceToken')).rejects.toThrow(
    'Could not unlock saved Cloud credentials with the system credential store.'
  )
  expect(disk['sync.deviceToken']).toBe(encrypted)
})
it('migrates legacy plaintext credentials on first access', async () => {
  disk['sync.encryptionKey'] = 'legacy-key'
  await expect(getSecret('sync.encryptionKey')).resolves.toBe('legacy-key')
  expect(disk['sync.encryptionKey']).toMatch(/^os:v1:/)
})
it('migrates readable vault ciphertext to safeStorage without losing the secret', async () => {
  cryptoMock.isAsyncEncryptionAvailable.mockResolvedValue(false)
  await setSecret('sync.deviceToken', 'vault-token')
  const vaultCiphertext = disk['sync.deviceToken']
  expect(vaultCiphertext).toMatch(/^vault:v1:/)
  cryptoMock.isAsyncEncryptionAvailable.mockResolvedValue(true)
  await expect(getSecret('sync.deviceToken')).resolves.toBe('vault-token')
  expect(disk['sync.deviceToken']).toMatch(/^os:v1:/)
  expect(disk['sync.deviceToken']).not.toBe(vaultCiphertext)
})
it('does not overwrite a newer credential when an async vault migration finishes late', async () => {
  cryptoMock.isAsyncEncryptionAvailable.mockResolvedValue(false)
  await setSecret('sync.deviceToken', 'vault-token')
  const vaultCiphertext = disk['sync.deviceToken']
  cryptoMock.isAsyncEncryptionAvailable.mockResolvedValue(true)
  cryptoMock.encryptStringAsync.mockImplementationOnce(async () => {
    disk['sync.deviceToken'] = 'os:v1:newer-credential'
    return Buffer.from('late-migration')
  })
  await expect(getSecret('sync.deviceToken')).resolves.toBe('vault-token')
  expect(disk['sync.deviceToken']).not.toBe(vaultCiphertext)
  expect(disk['sync.deviceToken']).toBe('os:v1:newer-credential')
})
it('keeps vault ciphertext if safeStorage migration fails', async () => {
  cryptoMock.isAsyncEncryptionAvailable.mockResolvedValue(false)
  await setSecret('sync.deviceToken', 'vault-token')
  const vaultCiphertext = disk['sync.deviceToken']
  cryptoMock.isAsyncEncryptionAvailable.mockResolvedValue(true)
  cryptoMock.encryptStringAsync.mockRejectedValueOnce(new Error('Key store unavailable'))
  await expect(getSecret('sync.deviceToken')).resolves.toBe('vault-token')
  expect(disk['sync.deviceToken']).toBe(vaultCiphertext)
})
it('does not return a stale credential after an in-flight OS decrypt races with clearing', async () => {
  let signalStarted!: () => void
  let finishDecryption!: (value: { result: string; shouldReEncrypt: boolean }) => void
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve
  })
  const decryption = new Promise<{ result: string; shouldReEncrypt: boolean }>((resolve) => {
    finishDecryption = resolve
  })
  disk['sync.deviceToken'] = `os:v1:${Buffer.from('encrypted:stale-token').toString('base64')}`
  cryptoMock.decryptStringAsync.mockImplementationOnce(async () => {
    signalStarted()
    return decryption
  })
  const read = getSecret('sync.deviceToken')
  await started
  clearSecret('sync.deviceToken')
  finishDecryption({ result: 'stale-token', shouldReEncrypt: false })
  await expect(read).resolves.toBe('')
})
it('does not let an in-flight secret write restore a credential after it was cleared', async () => {
  let signalStarted!: () => void
  let finishEncryption!: (value: Buffer<ArrayBuffer>) => void
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve
  })
  const encryption = new Promise<Buffer<ArrayBuffer>>((resolve) => {
    finishEncryption = resolve
  })
  cryptoMock.encryptStringAsync.mockImplementationOnce(async () => {
    signalStarted()
    return encryption
  })
  const write = setSecret('sync.deviceToken', 'token')
  await started
  clearSecret('sync.deviceToken')
  finishEncryption(Buffer.from('encrypted:token'))
  await expect(write).rejects.toThrow('superseded before it could be saved')
  expect(disk['sync.deviceToken']).toBe('')
})
it('requires the explicit async API for secret access', () => {
  expect(() => persistentStore.get('sync.deviceToken')).toThrow('Use getSecret()')
  expect(() => persistentStore.set('sync.deviceToken', 'token')).toThrow('Use setSecret()')
})
it('falls back to secure vault encryption when OS storage is unavailable', async () => {
  cryptoMock.isAsyncEncryptionAvailable.mockResolvedValue(false)
  await setSecret('sync.deviceToken', 'fallback-token')
  expect(disk['sync.deviceToken']).toMatch(/^vault:v1:/)
  expect(disk['sync.deviceToken']).not.toBe('fallback-token')
  await expect(getSecret('sync.deviceToken')).resolves.toBe('fallback-token')
  await setSecret('sync.deviceToken', '')
  await expect(getSecret('sync.deviceToken')).resolves.toBe('')
})
