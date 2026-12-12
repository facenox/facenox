import { describe, expect, it } from 'vitest'
import { shouldIgnoreSpaceScanShortcut } from './scanShortcut'

describe('shouldIgnoreSpaceScanShortcut', () => {
  it('ignores Space while a button or a child of a button is focused', () => {
    const button = document.createElement('button')
    const icon = document.createElement('span')
    button.append(icon)

    expect(shouldIgnoreSpaceScanShortcut(button)).toBe(true)
    expect(shouldIgnoreSpaceScanShortcut(icon)).toBe(true)
  })

  it.each(['input', 'textarea', 'select', '[role="button"]', '[tabindex="0"]'])(
    'ignores Space when a %s is focused',
    (selector) => {
      const element = document.createElement(selector.startsWith('[') ? 'div' : selector)
      if (selector.startsWith('[')) element.setAttribute(selector.slice(1, -1).split('=')[0], 'button')
      expect(shouldIgnoreSpaceScanShortcut(element)).toBe(true)
    }
  )

  it('allows the scan shortcut when focus is not on an interactive element', () => {
    expect(shouldIgnoreSpaceScanShortcut(document.createElement('div'))).toBe(false)
    expect(shouldIgnoreSpaceScanShortcut(null)).toBe(false)
  })
})
