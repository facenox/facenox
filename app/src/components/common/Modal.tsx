import React, { useEffect, useId, useRef } from 'react'
import { createPortal } from 'react-dom'
import { AnimatePresence, motion } from 'framer-motion'
import { ModalCloseButton } from '@/components/common/ModalCloseButton'

interface ModalProps {
  isOpen: boolean
  onClose?: () => void
  title?: React.ReactNode
  icon?: React.ReactNode
  children: React.ReactNode
  maxWidth?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | string
  hideCloseButton?: boolean
  headerActions?: React.ReactNode
  animateLayout?: boolean
  'aria-label'?: string
  'aria-labelledby'?: string
}

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled):not([type="hidden"]), select:not(:disabled), textarea:not(:disabled), [tabindex], [contenteditable="true"]'

function getFocusableElements(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) => element.tabIndex >= 0 && !element.closest('[hidden], [aria-hidden="true"]')
  )
}

function focusInitialElement(container: HTMLElement) {
  const firstFocusableElement = getFocusableElements(container)[0]
  ;(firstFocusableElement ?? container).focus()
}

export function Modal({
  isOpen,
  onClose,
  title,
  icon,
  children,
  maxWidth = 'sm',
  hideCloseButton = false,
  headerActions,
  animateLayout = false,
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy
}: ModalProps) {
  const modalRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const windowBarHeightPx = 32

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const modalElement = modalRef.current
    if (!modalElement) return

    if (e.key === 'Escape') {
      if (!onClose) return
      e.preventDefault()
      e.stopPropagation()
      onClose()
      return
    }

    if (e.key !== 'Tab') return

    const focusableElements = getFocusableElements(modalElement)
    if (focusableElements.length === 0) {
      e.preventDefault()
      modalElement.focus()
      return
    }

    const firstElement = focusableElements[0]
    const lastElement = focusableElements[focusableElements.length - 1]
    const activeElement = document.activeElement

    if (activeElement === modalElement || !modalElement.contains(activeElement)) {
      e.preventDefault()
      ;(e.shiftKey ? lastElement : firstElement).focus()
      return
    }

    if (e.shiftKey && activeElement === firstElement) {
      e.preventDefault()
      lastElement.focus()
    } else if (!e.shiftKey && activeElement === lastElement) {
      e.preventDefault()
      firstElement.focus()
    }
  }

  useEffect(() => {
    if (!isOpen || !modalRef.current) return

    const modalElement = modalRef.current
    const previouslyFocusedElement = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const handleFocusIn = (event: FocusEvent) => {
      if (event.target instanceof Node && modalElement.contains(event.target)) return
      focusInitialElement(modalElement)
    }

    document.addEventListener('focusin', handleFocusIn)
    focusInitialElement(modalElement)

    return () => {
      document.removeEventListener('focusin', handleFocusIn)
      if (previouslyFocusedElement?.isConnected) previouslyFocusedElement.focus()
    }
  }, [isOpen])

  const labelledBy = ariaLabelledBy ?? (!ariaLabel && Boolean(title) ? titleId : undefined)

  const maxWidthClass =
    {
      sm: 'max-w-sm',
      md: 'max-w-md',
      lg: 'max-w-lg',
      xl: 'max-w-xl',
      '2xl': 'max-w-2xl'
    }[maxWidth] || maxWidth

  const snappyTransition = {
    duration: 0.25,
    ease: [0.16, 1, 0.3, 1] as const
  }

  const modalContent = (
    <AnimatePresence>
      {isOpen && (
        <div
          className='fixed inset-0 z-100 flex items-center justify-center p-4'
          style={{ top: `${windowBarHeightPx}px` }}>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className='absolute inset-0 bg-black/70 backdrop-blur-xs'
            onClick={onClose}
          />

          <motion.div
            ref={modalRef}
            role='dialog'
            aria-modal='true'
            aria-label={ariaLabel}
            aria-labelledby={labelledBy}
            tabIndex={-1}
            onKeyDown={handleKeyDown}
            layout={animateLayout}
            initial={{ opacity: 0, scale: 0.95, y: 10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: 10 }}
            transition={snappyTransition}
            style={{ willChange: 'transform, opacity' }}
            className={`bg-surface-elevated relative z-10 w-full overflow-hidden rounded-xl border border-white/10 shadow-2xl backdrop-blur-xl ${maxWidthClass}`}
            onClick={(e) => e.stopPropagation()}>
            <div className='p-5'>
              {(title || !hideCloseButton || headerActions) && (
                <div className={`flex items-start ${title ? 'mb-5 justify-between gap-4' : 'mb-2 justify-end'}`}>
                  {title && (
                    <div className='flex min-w-0 flex-1 items-center gap-2 pr-2'>
                      {icon}
                      <div
                        id={titleId}
                        className={
                          typeof title === 'string' ?
                            'min-w-0 flex-1 truncate py-0.5 text-base leading-normal font-semibold tracking-tight text-white'
                          : 'min-w-0 flex-1 text-white'
                        }>
                        {title}
                      </div>
                    </div>
                  )}
                  <div className='flex shrink-0 items-center gap-4'>
                    {headerActions}
                    {!hideCloseButton && onClose && <ModalCloseButton onClick={onClose} />}
                  </div>
                </div>
              )}
              {children}
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )

  return createPortal(modalContent, document.body)
}
