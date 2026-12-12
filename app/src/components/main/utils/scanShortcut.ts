const INTERACTIVE_SHORTCUT_TARGETS = [
  'button',
  'a[href]',
  'input',
  'textarea',
  'select',
  '[role="button"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="menuitem"]',
  '[role="tab"]',
  '[contenteditable="true"]',
  '[tabindex]:not([tabindex="-1"])'
].join(', ')

export function shouldIgnoreSpaceScanShortcut(activeElement: Element | null): boolean {
  if (!activeElement) return false
  const element = activeElement as HTMLElement
  return element.isContentEditable || Boolean(element.closest(INTERACTIVE_SHORTCUT_TARGETS))
}
