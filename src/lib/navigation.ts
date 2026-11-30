export type AppPage = 'clock' | 'analytics' | 'calendar' | 'history' | 'settings'

export const PAGE_HASHES: Record<AppPage, string> = {
  clock: '',
  analytics: '#insights',
  calendar: '#calendar',
  history: '#history',
  settings: '#settings',
}

const VALID_PAGES = new Set<AppPage>(['clock', 'analytics', 'calendar', 'history', 'settings'])

export function isValidAppPage(value: unknown): value is AppPage {
  return typeof value === 'string' && VALID_PAGES.has(value as AppPage)
}

export function pageFromHash(hash: string): AppPage {
  const normalized = (hash || '').trim().toLowerCase()
  if (normalized === '#insights' || normalized === '#analytics') return 'analytics'
  if (normalized === '#calendar') return 'calendar'
  if (normalized === '#history') return 'history'
  if (normalized === '#settings') return 'settings'
  return 'clock'
}

export function isOAuthCallbackUrl(hash: string, search: string): boolean {
  const h = hash || ''
  const s = search || ''
  return (
    h.includes('access_token=') ||
    h.includes('refresh_token=') ||
    h.includes('error_description=') ||
    s.includes('code=')
  )
}

export interface HistoryLike {
  state: unknown
  replaceState: (data: unknown, unused: string, url?: string | URL | null) => void
  pushState: (data: unknown, unused: string, url?: string | URL | null) => void
  back: () => void
}

/**
 * Pure transition planner for Clock-rooted SPA history.
 *
 * Ensures that:
 * - Leaving Clock pushes a new history entry so browser Back returns to Clock.
 * - Switching between non-Clock pages replaces the top entry so Back from ANY
 *   non-Clock page goes straight back to Clock instead of exiting the site.
 * - Returning to Clock pops the non-Clock entry cleanly via history.back()
 *   when one is present, preventing duplicate forward/back loops.
 */
export type HistoryTransitionPlan =
  | { action: 'none' }
  | { action: 'push'; page: AppPage; url: string }
  | { action: 'replace'; page: AppPage; url: string }
  | { action: 'back_to_clock' }

export function planPageHistoryTransition(
  currentPage: AppPage,
  nextPage: AppPage,
  historyStatePage: unknown,
  baseUrl: string
): HistoryTransitionPlan {
  if (nextPage === currentPage) {
    return { action: 'none' }
  }

  if (nextPage === 'clock') {
    if (isValidAppPage(historyStatePage) && historyStatePage !== 'clock') {
      return { action: 'back_to_clock' }
    }
    return { action: 'replace', page: 'clock', url: baseUrl }
  }

  const targetUrl = `${baseUrl}${PAGE_HASHES[nextPage]}`
  if (currentPage === 'clock') {
    return { action: 'push', page: nextPage, url: targetUrl }
  }
  return { action: 'replace', page: nextPage, url: targetUrl }
}

export function getInitialPageFromLocation(hash: string, search: string): AppPage {
  if (isOAuthCallbackUrl(hash, search)) return 'clock'
  return pageFromHash(hash)
}

export function syncInitialHistoryEntry(
  historyObj: HistoryLike,
  initialPage: AppPage,
  baseUrl: string,
  hash: string,
  search: string
): void {
  if (isOAuthCallbackUrl(hash, search)) return

  const prevState =
    historyObj.state && typeof historyObj.state === 'object'
      ? (historyObj.state as Record<string, unknown>)
      : {}

  if (initialPage === 'clock') {
    historyObj.replaceState({ ...prevState, chronoPage: 'clock' }, '', baseUrl)
    return
  }

  // Always seed a 'clock' entry below a deep-linked non-clock page so Back returns to Clock.
  if (prevState.chronoPage !== initialPage) {
    historyObj.replaceState({ ...prevState, chronoPage: 'clock' }, '', baseUrl)
    historyObj.pushState({ chronoPage: initialPage }, '', `${baseUrl}${PAGE_HASHES[initialPage]}`)
  }
}
