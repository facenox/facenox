import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { Modal } from './Modal'

describe('Modal accessibility and focus behavior', () => {
  it('exposes dialog semantics and labels the dialog from its title', () => {
    render(
      <Modal isOpen title='Confirm deletion' onClose={vi.fn()}>
        <p>This action cannot be undone.</p>
      </Modal>
    )

    const dialog = screen.getByRole('dialog', { name: 'Confirm deletion' })
    expect(dialog).toHaveAttribute('aria-modal', 'true')
    expect(within(dialog).getByRole('button', { name: 'Close dialog' })).toHaveFocus()
  })

  it('accepts explicit accessible names for title-less dialogs', () => {
    const { unmount } = render(
      <Modal isOpen aria-label='Unsaved changes' hideCloseButton>
        <p>Save your changes before leaving?</p>
      </Modal>
    )

    expect(screen.getByRole('dialog', { name: 'Unsaved changes' })).toBeInTheDocument()
    unmount()

    render(
      <>
        <span id='custom-dialog-label'>Session details</span>
        <Modal isOpen aria-labelledby='custom-dialog-label' hideCloseButton>
          <p>Session information</p>
        </Modal>
      </>
    )

    expect(screen.getByRole('dialog', { name: 'Session details' })).toBeInTheDocument()
  })

  it('contains focus, wraps Tab in both directions, and handles Escape', () => {
    const onClose = vi.fn()
    render(
      <Modal isOpen title='Focus test' onClose={onClose}>
        <button type='button'>First action</button>
        <button type='button'>Last action</button>
      </Modal>
    )

    const dialog = screen.getByRole('dialog', { name: 'Focus test' })
    const closeButton = within(dialog).getByRole('button', { name: 'Close dialog' })

    const lastAction = within(dialog).getByRole('button', { name: 'Last action' })

    expect(closeButton).toHaveFocus()

    fireEvent.keyDown(lastAction, { key: 'Tab' })
    expect(closeButton).toHaveFocus()

    fireEvent.keyDown(closeButton, { key: 'Tab', shiftKey: true })
    expect(lastAction).toHaveFocus()

    const outsideButton = document.createElement('button')
    document.body.append(outsideButton)
    outsideButton.focus()
    expect(closeButton).toHaveFocus()
    outsideButton.remove()

    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('focuses the dialog when it has no focusable descendants', () => {
    render(
      <Modal isOpen aria-label='Information' hideCloseButton>
        <p>There are no available actions.</p>
      </Modal>
    )

    const dialog = screen.getByRole('dialog', { name: 'Information' })
    expect(dialog).toHaveFocus()

    fireEvent.keyDown(dialog, { key: 'Tab' })
    expect(dialog).toHaveFocus()
  })

  it('restores focus to the opener after closing', () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()

    const { rerender } = render(
      <Modal isOpen title='Continue?' hideCloseButton>
        <button type='button'>Continue</button>
      </Modal>
    )

    expect(screen.getByRole('button', { name: 'Continue' })).toHaveFocus()

    rerender(
      <Modal isOpen={false} title='Continue?' hideCloseButton>
        <button type='button'>Continue</button>
      </Modal>
    )

    expect(opener).toHaveFocus()
    opener.remove()
  })
})
