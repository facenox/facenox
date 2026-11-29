import { Crown } from 'lucide-react'
import { Tooltip } from '@/components/shared/Tooltip'

export function CloudPlanMarker() {
  const label = 'Available on Facenox Cloud Starter and higher'

  return (
    <Tooltip content={label} position='top'>
      <span role='img' aria-label={label} className='inline-flex shrink-0 items-center text-cyan-400/80'>
        <Crown aria-hidden='true' className='size-3.5' />
      </span>
    </Tooltip>
  )
}
