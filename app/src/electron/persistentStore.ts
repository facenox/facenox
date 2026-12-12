import Store, { type Options as StoreOptions } from 'electron-store'
import { app, safeStorage } from 'electron'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import isDev from './util.js'
import { type PersistentSettingsSchema, defaultSettings } from '../services/persistentSettingsDefaults.js'

interface TypedStore<T> {
  get(key: string): unknown
  set(key: string, value: unknown): void
  delete(key: string): void
  clear(): void
  store: T
}

const storeOptions: StoreOptions<PersistentSettingsSchema> & { projectName: string } = {
  name: 'config',
  defaults: { ...defaultSettings },
  projectName: 'Facenox'
}

// If in development, isolate the config file from production AppData
if (isDev()) {
  const currentDir = path.dirname(fileURLToPath(import.meta.url))
  // Points to the 'data' folder in the repo root
  storeOptions.cwd = path.join(currentDir, '..', '..', '..', 'data')
}

const rawStore: TypedStore<PersistentSettingsSchema> = new Store<PersistentSettingsSchema>(
  storeOptions
) as unknown as TypedStore<PersistentSettingsSchema>

const secretKeys = new Set(['sync.deviceToken', 'sync.encryptionKey', 'sync.directPairingAttempt'])
const protectedPrefix = 'os:v1:'
const vaultPrefix = 'vault:v1:'
const IV_LENGTH = 12

export async function isSafeStorageUsable(): Promise<boolean> {
  try {
    return (
      Boolean(await safeStorage?.isAsyncEncryptionAvailable?.()) &&
      (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
    )
  } catch {
    return false
  }
}

function getStoreDir(): string {
  if (storeOptions.cwd) return storeOptions.cwd
  try {
    if (app && typeof app.getPath === 'function') {
      return isDev() ? path.join(app.getAppPath(), '..', 'data') : path.join(app.getPath('userData'), 'data')
    }
  } catch {
    // fallback
  }
  return path.join(process.cwd(), 'data')
}

let cachedVaultKey: Buffer | null = null
const secretWriteRevisions = new Map<string, number>()

function nextSecretWriteRevision(key: string): number {
  const revision = (secretWriteRevisions.get(key) ?? 0) + 1
  secretWriteRevisions.set(key, revision)
  return revision
}

export function getVaultKey(createIfMissing = true): Buffer {
  if (cachedVaultKey) return cachedVaultKey
  const dir = getStoreDir()
  const keyPath = path.join(dir, '.machine_key')
  const readKey = () => {
    const raw = fs.readFileSync(keyPath)
    if (raw.length !== 32) throw new Error('The local vault key has an invalid length.')
    cachedVaultKey = raw
    return raw
  }
  try {
    return readKey()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !createIfMissing) throw error
  }

  const newKey = crypto.randomBytes(32)
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(keyPath, newKey, { mode: 0o600, flag: 'wx', flush: true })
    try {
      fs.chmodSync(keyPath, 0o600)
    } catch {
      // non-posix ignore
    }
    cachedVaultKey = newKey
    return newKey
  } catch (error) {
    // Another process may have created the shared vault key while we were reading.
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return readKey()
    throw error
  }
}

export function encryptWithVault(plaintext: string): string {
  const key = getVaultKey()
  const iv = crypto.randomBytes(IV_LENGTH)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `${vaultPrefix}${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`
}

export function decryptWithVault(value: string): string {
  const payload = value.slice(vaultPrefix.length)
  const [ivB64, tagB64, dataB64] = payload.split('.')
  if (!ivB64 || !tagB64 || !dataB64) {
    throw new Error('Invalid vault credential format.')
  }
  const key = getVaultKey(false)
  const iv = Buffer.from(ivB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  const encrypted = Buffer.from(dataB64, 'base64')

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
}

export async function requireSecretStorage() {
  if (await isSafeStorageUsable()) return
  try {
    getVaultKey()
  } catch (error) {
    throw new Error(
      'Secure credential storage is unavailable. Unlock/configure the system keyring or ensure local vault directory is writable.',
      { cause: error }
    )
  }
}

export async function getSecret(key: string): Promise<string> {
  if (!secretKeys.has(key)) throw new Error(`Unsupported secret setting: ${key}`)
  const revision = secretWriteRevisions.get(key) ?? 0
  const value = rawStore.get(key)
  if (typeof value !== 'string' || !value) return ''

  if (value.startsWith(protectedPrefix)) {
    try {
      const encrypted = Buffer.from(value.slice(protectedPrefix.length), 'base64')
      let decrypted = await safeStorage.decryptStringAsync(encrypted)
      if (decrypted.shouldReEncrypt) {
        decrypted = await safeStorage.decryptStringAsync(encrypted)
      }
      if ((secretWriteRevisions.get(key) ?? 0) !== revision) return getSecret(key)
      return decrypted.result
    } catch (error) {
      throw new Error('Could not unlock saved Cloud credentials with the system credential store.', { cause: error })
    }
  }

  if (value.startsWith(vaultPrefix)) {
    const plaintext = decryptWithVault(value)
    if (await isSafeStorageUsable()) {
      try {
        const encrypted = await safeStorage.encryptStringAsync(plaintext)
        if ((secretWriteRevisions.get(key) ?? 0) === revision && rawStore.get(key) === value) {
          rawStore.set(key, protectedPrefix + encrypted.toString('base64'))
        }
      } catch {
        // Keep the original vault ciphertext if re-encryption cannot complete.
      }
    }
    if ((secretWriteRevisions.get(key) ?? 0) !== revision) return getSecret(key)
    return plaintext
  }

  // Older releases stored these values as plaintext; replace them only after
  // secure storage has successfully produced a ciphertext.
  await requireSecretStorage()
  if (await isSafeStorageUsable()) {
    const encrypted = await safeStorage.encryptStringAsync(value)
    if ((secretWriteRevisions.get(key) ?? 0) === revision && rawStore.get(key) === value) {
      rawStore.set(key, protectedPrefix + encrypted.toString('base64'))
    }
  } else if ((secretWriteRevisions.get(key) ?? 0) === revision && rawStore.get(key) === value) {
    rawStore.set(key, encryptWithVault(value))
  }
  if ((secretWriteRevisions.get(key) ?? 0) !== revision) return getSecret(key)
  return value
}

export async function setSecret(key: string, value: string): Promise<void> {
  if (!secretKeys.has(key)) throw new Error(`Unsupported secret setting: ${key}`)
  const revision = nextSecretWriteRevision(key)
  if (!value) {
    rawStore.set(key, '')
    return
  }
  await requireSecretStorage()
  if (await isSafeStorageUsable()) {
    const encrypted = await safeStorage.encryptStringAsync(value)
    if (secretWriteRevisions.get(key) !== revision) {
      throw new Error(`The ${key} update was superseded before it could be saved.`)
    }
    rawStore.set(key, protectedPrefix + encrypted.toString('base64'))
  } else {
    if (secretWriteRevisions.get(key) !== revision) {
      throw new Error(`The ${key} update was superseded before it could be saved.`)
    }
    rawStore.set(key, encryptWithVault(value))
  }
}

export function clearSecret(key: string): void {
  if (!secretKeys.has(key)) throw new Error(`Unsupported secret setting: ${key}`)
  nextSecretWriteRevision(key)
  rawStore.set(key, '')
}

export const persistentStore: TypedStore<PersistentSettingsSchema> = {
  get(key) {
    if (secretKeys.has(key)) throw new Error(`Use getSecret() to read ${key}.`)
    return rawStore.get(key)
  },
  set(key, value) {
    if (secretKeys.has(key)) throw new Error(`Use setSecret() to write ${key}.`)
    rawStore.set(key, value)
  },
  delete(key) {
    if (secretKeys.has(key)) nextSecretWriteRevision(key)
    rawStore.delete(key)
  },
  clear() {
    for (const key of secretKeys) nextSecretWriteRevision(key)
    rawStore.clear()
  },
  get store() {
    return rawStore.store
  }
}
