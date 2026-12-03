import type { CooldownInfo } from '@/components/main/types'
import { AnimatePresence, motion } from 'framer-motion'
import { useState, useEffect } from 'react'
import { Check } from 'lucide-react'

interface CooldownOverlayProps {
  persistentCooldowns: Map<string, CooldownInfo>
  attendanceCooldownSeconds: number
}

const MAX_CHIP_DISPLAY_DURATION_MS = 8000

export function CooldownOverlay({ persistentCooldowns }: CooldownOverlayProps) {
  const [now, setNow] = useState(() => Date.now())

  const hasActiveCooldowns = persistentCooldowns.size > 0

  useEffect(() => {
    if (!hasActiveCooldowns) return

    requestAnimationFrame(() => setNow(Date.now()))

    const interval = setInterval(() => {
      setNow(Date.now())
    }, 200)

    return () => clearInterval(interval)
  }, [hasActiveCooldowns])

  // Defensive deduplication by personId so a single person only ever displays one visual chip at a time
  const uniqueByPerson = new Map<string, { key: string; info: CooldownInfo }>()

  for (const [key, info] of persistentCooldowns.entries()) {
    const elapsed = now - info.startTime
    const visualThreshold = Math.min(info.cooldownDurationSeconds * 1000, MAX_CHIP_DISPLAY_DURATION_MS)
    const isVisuallyActive = (elapsed >= 0 && elapsed < visualThreshold) || elapsed < 0

    if (isVisuallyActive) {
      const existing = uniqueByPerson.get(info.personId)
      if (!existing || info.startTime > existing.info.startTime) {
        uniqueByPerson.set(info.personId, { key, info })
      }
    }
  }

  const activeItems = Array.from(uniqueByPerson.values())
    .sort((a, b) => b.info.startTime - a.info.startTime)
    .slice(0, 3)

  return (
    <div className='pointer-events-none absolute top-6 left-6 z-100 flex flex-col gap-2'>
      <AnimatePresence mode='popLayout'>
        {activeItems.map(({ key, info }) => (
          <motion.div
            layout
            key={key}
            initial={{ opacity: 0, x: -20, scale: 0.9 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, scale: 0.9, transition: { duration: 0.2 } }}
            transition={{
              duration: 0.3,
              ease: 'easeOut',
              layout: { duration: 0.2 }
            }}
            className='group relative'>
            <div className='bg-surface-base/85 relative flex items-center gap-2.5 rounded-full border border-cyan-500/25 px-3.5 py-2 pr-4 shadow-[0_8px_30px_rgba(0,0,0,0.5)] backdrop-blur-md'>
              <Check className='size-4 shrink-0 stroke-[2.5] text-cyan-400' />
              <h4 className='max-w-[220px] truncate text-sm font-semibold text-white'>
                {info.memberName || 'Authorized'}
              </h4>
            </div>

            <div className='absolute -inset-0.5 rounded-full bg-cyan-500/10 opacity-0 blur-md transition-opacity group-hover:opacity-100' />
          </motion.div>
        ))}
      </AnimatePresence>
    </div>
  )
}
