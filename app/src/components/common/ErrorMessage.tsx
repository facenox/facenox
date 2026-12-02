import { AlertCircle, X } from 'lucide-react'
import { ErrorText } from './ErrorText'

interface ErrorMessageProps {
  message: string
  onClose?: () => void
  className?: string
  showIcon?: boolean
}

export function ErrorMessage({ message, onClose, className = '', showIcon = true }: ErrorMessageProps) {
  return (
    <div
      role='alert'
      className={`flex items-center gap-2.5 rounded-xl border border-rose-500/20 bg-rose-500/10 px-3.5 py-2.5 text-xs font-medium text-rose-200 shadow-[0_4px_16px_rgba(0,0,0,0.2)] backdrop-blur-sm ${className}`}>
      {showIcon && <AlertCircle className='size-3.5 shrink-0 text-rose-400' />}
      <div className='min-w-0 flex-1 leading-snug'>
        <ErrorText message={message} />
      </div>
      {onClose && (
        <button
          type='button'
          onClick={onClose}
          className='-mr-1 ml-1 flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-rose-300/60 transition-colors hover:bg-white/10 hover:text-rose-200 focus-visible:outline-none'
          aria-label='Dismiss error'>
          <X className='size-3.5' />
        </button>
      )}
    </div>
  )
}
