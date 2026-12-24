import { InfoPopover } from '@/components/shared'

const ATTENDANCE_MODE_DETAILS = [
  {
    label: 'Attendance',
    description: 'Records one presence per member each day.'
  },
  {
    label: 'Time in & time out',
    description: 'One arrival and departure each day.'
  },
  {
    label: 'Visits',
    description: 'Records separate visits when members leave and return.'
  }
] as const

export function AttendanceModeInfoPopover() {
  return (
    <InfoPopover
      title='Mode'
      description='Choose what to record for this group.'
      detailsNode={ATTENDANCE_MODE_DETAILS.map(({ label, description }) => (
        <span key={label}>
          <span className='font-semibold text-white/80'>{label}</span>
          {`: ${description}`}
        </span>
      ))}
      side='right'
      widthClass='w-96 max-w-[calc(100vw-2rem)]'
    />
  )
}
