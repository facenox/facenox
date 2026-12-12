import { describe, expect, it, vi } from 'vitest'
import { generateRecoveryKey } from './recoveryKey'

describe('generateRecoveryKey', () => {
  it('uses Web Crypto and returns an unambiguous key in XXXX-XXXX format', () => {
    const secureRandom = vi.spyOn(globalThis.crypto, 'getRandomValues')
    const weakRandom = vi.spyOn(Math, 'random')

    const key = generateRecoveryKey()

    expect(secureRandom).toHaveBeenCalled()
    expect(weakRandom).not.toHaveBeenCalled()
    expect(key).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/)
  })
})
