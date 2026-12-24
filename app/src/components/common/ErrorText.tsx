import { isTechnicalErrorMessage } from '@/utils/errorText'

interface ErrorTextProps {
  message: string
  summary?: string
}

/** Keep actionable messages visible; put raw transport diagnostics behind a disclosure. */
export function ErrorText({ message, summary }: ErrorTextProps) {
  const technical = isTechnicalErrorMessage(message)

  if (!technical) return <span>{message}</span>

  return (
    <div className='min-w-0'>
      <p>{summary || 'Facenox could not complete the request.'}</p>
      <details className='technical-details mt-1 text-left text-xs'>
        <summary className='focus-ring cursor-pointer rounded underline underline-offset-2 focus-visible:outline'>
          Technical details
        </summary>
        <pre className='mt-2 max-h-40 overflow-auto font-mono text-[11px] break-words whitespace-pre-wrap'>
          {message}
        </pre>
      </details>
    </div>
  )
}
