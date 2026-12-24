export interface ParsedSyncError {
  isPlanQuota: boolean
  isAuthError: boolean
  title: string
  description: string
  technicalDetails?: string
  currentPeople?: number
  peopleLimit?: number
  actionUrl?: string
  actionLabel?: string
}

const AUTH_ERROR_PATTERN =
  /HTTP\s*401|unauthorized device(?: token)?|invalid device token|no longer paired or authorized|device (?:is )?(?:unpaired|revoked)/i

export function isAuthSyncError(err?: string | null): boolean {
  return Boolean(err && AUTH_ERROR_PATTERN.test(err))
}

export function isOfflineError(err: string | null): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return true
  }
  if (!err) return false
  const lower = err.toLowerCase()
  return (
    lower.includes('fetch failed') ||
    lower.includes('failed to fetch') ||
    lower.includes('network error') ||
    lower.includes('networkerror') ||
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('ehostunreach') ||
    lower.includes('etimedout') ||
    lower.includes('no internet')
  )
}

const PLAN_QUOTA_MARKERS = [
  'Plan limit exceeded',
  'PLAN_QUOTA_HARD_EXCEEDED',
  'Plan member limit exceeded',
  'Total active members reached'
]

export function isQuotaSyncError(err?: string | null): boolean {
  return Boolean(err && PLAN_QUOTA_MARKERS.some((marker) => err.includes(marker)))
}

export function isNetworkSyncError(err?: string | null): boolean {
  if (isOfflineError(err ?? null)) return true
  if (!err) return false
  return /\btimed out\b|ETIMEDOUT|aborted due to timeout/i.test(err)
}

export function formatErrorMessage(err: string | null): string {
  if (!err) return ''
  if (err.includes('<!DOCTYPE') || err.includes('<html') || err.includes('<head')) {
    return 'Cloud returned an unexpected response. Check the server address in Cloud sync settings.'
  }
  return err
}

export function parseSyncError(err: string | null): ParsedSyncError {
  if (!err) {
    return {
      isPlanQuota: false,
      isAuthError: false,
      title: 'Sync failed',
      description: 'Unable to complete sync.'
    }
  }

  // Quota & Plan limits
  if (isQuotaSyncError(err)) {
    const match = err.match(/reached\s+(\d+)\s*\(limit:\s*(\d+)/i)
    const currentPeople = match ? parseInt(match[1], 10) : undefined
    const peopleLimit = match ? parseInt(match[2], 10) : undefined

    return {
      isPlanQuota: true,
      isAuthError: false,
      title: 'Plan member limit reached',
      description:
        currentPeople && peopleLimit ?
          `This computer has ${currentPeople.toLocaleString()} active members, above the Cloud plan limit of ${peopleLimit.toLocaleString()}. Review the member list or upgrade the plan before syncing again.`
        : 'The active member count exceeds the Cloud plan limit. Review the member list or upgrade the plan before syncing again.',
      currentPeople,
      peopleLimit,
      actionUrl: '/pricing',
      actionLabel: 'Upgrade plan'
    }
  }

  // HTML dump check
  if (err.includes('<!DOCTYPE') || err.includes('<html') || err.includes('<head')) {
    return {
      isPlanQuota: false,
      isAuthError: false,
      title: 'Unexpected server response',
      description: formatErrorMessage(err),
      technicalDetails: err
    }
  }

  // Clean developer telemetry prefixes and repetitive timeout phrasing
  const withoutTelemetry = err
    .replace(/^Snapshot synced\.\s*/i, '')
    .replace(/^Cloud updates downloaded\.\s*/i, '')
    .replace(/^Pulled \d+ groups?, \d+ members\.(?: Imported \d+ face templates\.)?\s*/i, '')
    .replace(/\.{2,}/g, '.')
    .trim()

  if (isAuthSyncError(withoutTelemetry)) {
    return {
      isPlanQuota: false,
      isAuthError: true,
      title: 'Re-pair required',
      description: 'This computer is no longer authorized to sync with Facenox Cloud. Unpair it and pair it again.',
      technicalDetails: withoutTelemetry
    }
  }

  if (
    /aborted due to timeout/i.test(withoutTelemetry) ||
    /\btimed out\b/i.test(withoutTelemetry) ||
    /\bETIMEDOUT\b/i.test(withoutTelemetry)
  ) {
    return {
      isPlanQuota: false,
      isAuthError: false,
      title: 'Connection to Cloud timed out',
      description:
        'Cloud took too long to respond. Sync will retry automatically; attendance continues working offline.',
      technicalDetails: withoutTelemetry
    }
  }

  if (isOfflineError(withoutTelemetry)) {
    return {
      isPlanQuota: false,
      isAuthError: false,
      title: 'Offline',
      description: 'No internet connection. Attendance continues working locally and updates will sync once online.',
      technicalDetails: withoutTelemetry
    }
  }

  const cleaned = withoutTelemetry
    .replace(/^Upload failed:\s*/i, '')
    .replace(/^Sync failed on chunk \d+\/\d+:\s*/i, '')
    .replace(/^Sync rejected:\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim()

  return {
    isPlanQuota: false,
    isAuthError: false,
    title: 'Sync failed',
    description: cleaned || 'An unexpected error occurred during sync.'
  }
}
