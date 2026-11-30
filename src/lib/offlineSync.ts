/**
 * Offline detection, network error classification, and persistent offline sync queue.
 *
 * Pure/DOM-light utilities so offline queueing and reconnection reconciliation
 * can be verified cleanly in automated tests as well as in the browser.
 */

import type { AppCategory, AppPreferences, AppSession } from './db'

export type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem?(key: string): void
}

export type QueuedCategoryUpsert = {
  category: AppCategory
  sortOrder: number
  updatedAt: number
  attemptedCloud?: boolean
}

export type QueuedSessionUpsert = {
  session: AppSession
  updatedAt: number
  attemptedCloud?: boolean
}

export type QueuedDelete = {
  localId: string
  cloudId?: string
  deletedAt: number
}

export type UserSyncQueue = {
  categoryUpserts: Record<string, QueuedCategoryUpsert>
  categoryDeletes: Record<string, QueuedDelete>
  sessionUpserts: Record<string, QueuedSessionUpsert>
  sessionDeletes: Record<string, QueuedDelete>
  preferences: AppPreferences | null
}

const QUEUE_STORAGE_PREFIX = 'chrono-sync-queue-v1:'

const NETWORK_ERROR_PATTERNS = [
  'failed to fetch',
  'fetch failed',
  'networkerror',
  'network error',
  'network request failed',
  'load failed',
  'internet connection appears to be offline',
  'network connection was lost',
  'unable to connect',
  'net::err_',
  'err_internet_disconnected',
  'err_network_changed',
  'err_name_not_resolved',
  'err_connection_refused',
  'err_connection_reset',
  'err_connection_timed_out',
  'err_address_unreachable',
  'err_timed_out',
  'econnrefused',
  'enotfound',
  'etimedout',
  'econnreset',
  'enetunreach',
  'ehostunreach',
  'eai_again',
]

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage
    }
  } catch {
    // Ignore storage access restrictions
  }
  return null
}

export function isBrowserOnline(): boolean {
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.onLine === 'boolean') {
      return navigator.onLine
    }
  } catch {
    // Ignore navigator access errors
  }
  return true
}

function collectErrorText(err: unknown, depth = 0): { texts: string[]; name: string; status: number | undefined } {
  if (!err || depth > 3) {
    return { texts: [], name: '', status: undefined }
  }
  if (typeof err === 'string') {
    return { texts: [err], name: '', status: undefined }
  }
  if (typeof err !== 'object') {
    return { texts: [], name: '', status: undefined }
  }

  const obj = err as Record<string, unknown>
  const texts: string[] = []
  const name = typeof obj.name === 'string' ? obj.name : ''
  const status = typeof obj.status === 'number' ? obj.status : undefined

  for (const field of ['message', 'details', 'hint', 'error_description']) {
    if (typeof obj[field] === 'string' && obj[field]) {
      texts.push(obj[field] as string)
    }
  }

  for (const nestedField of ['cause', 'originalError']) {
    if (obj[nestedField]) {
      const nested = collectErrorText(obj[nestedField], depth + 1)
      texts.push(...nested.texts)
    }
  }

  return { texts, name, status }
}

/**
 * Determines whether a thrown/returned error represents a network disconnection
 * or offline fetch failure rather than an application or database validation error.
 */
export function isNetworkError(err: unknown): boolean {
  if (!err) return false

  const { texts, name, status } = collectErrorText(err)
  const combined = texts.join(' ').toLowerCase()

  for (const pattern of NETWORK_ERROR_PATTERNS) {
    if (combined.includes(pattern)) {
      return true
    }
  }

  // Supabase Auth throws AuthRetryableFetchError with status 0 when fetch rejects
  if (name === 'AuthRetryableFetchError' && (status === 0 || status === undefined)) {
    return true
  }

  // If browser reports offline and error does not represent an HTTP 4xx/5xx response
  if (!isBrowserOnline() && (status === undefined || status === 0)) {
    return true
  }

  return false
}

export function createEmptySyncQueue(): UserSyncQueue {
  return {
    categoryUpserts: {},
    categoryDeletes: {},
    sessionUpserts: {},
    sessionDeletes: {},
    preferences: null,
  }
}

function queueStorageKey(userId: string): string {
  return `${QUEUE_STORAGE_PREFIX}${userId}`
}

export function readSyncQueue(userId: string, storage: StorageLike | null = getDefaultStorage()): UserSyncQueue {
  if (!userId || !storage) return createEmptySyncQueue()
  try {
    const raw = storage.getItem(queueStorageKey(userId))
    if (!raw) return createEmptySyncQueue()
    const parsed = JSON.parse(raw) as Partial<UserSyncQueue> | null
    if (!parsed || typeof parsed !== 'object') return createEmptySyncQueue()
    return {
      categoryUpserts: parsed.categoryUpserts && typeof parsed.categoryUpserts === 'object' ? parsed.categoryUpserts : {},
      categoryDeletes: parsed.categoryDeletes && typeof parsed.categoryDeletes === 'object' ? parsed.categoryDeletes : {},
      sessionUpserts: parsed.sessionUpserts && typeof parsed.sessionUpserts === 'object' ? parsed.sessionUpserts : {},
      sessionDeletes: parsed.sessionDeletes && typeof parsed.sessionDeletes === 'object' ? parsed.sessionDeletes : {},
      preferences: parsed.preferences && typeof parsed.preferences === 'object' ? parsed.preferences : null,
    }
  } catch {
    return createEmptySyncQueue()
  }
}

export function writeSyncQueue(
  userId: string,
  queue: UserSyncQueue,
  storage: StorageLike | null = getDefaultStorage()
): void {
  if (!userId || !storage) return
  try {
    if (getPendingSyncCount(queue) === 0) {
      storage.removeItem?.(queueStorageKey(userId))
      if (!storage.removeItem) {
        storage.setItem(queueStorageKey(userId), JSON.stringify(createEmptySyncQueue()))
      }
      return
    }
    storage.setItem(queueStorageKey(userId), JSON.stringify(queue))
  } catch {
    // Ignore storage quota errors
  }
}

export function clearSyncQueue(userId: string, storage: StorageLike | null = getDefaultStorage()): void {
  if (!userId || !storage) return
  try {
    if (storage.removeItem) {
      storage.removeItem(queueStorageKey(userId))
    } else {
      storage.setItem(queueStorageKey(userId), JSON.stringify(createEmptySyncQueue()))
    }
  } catch {
    // Ignore
  }
}

export function getPendingSyncCount(queue: UserSyncQueue): number {
  return (
    Object.keys(queue.categoryUpserts).length +
    Object.keys(queue.categoryDeletes).length +
    Object.keys(queue.sessionUpserts).length +
    Object.keys(queue.sessionDeletes).length +
    (queue.preferences ? 1 : 0)
  )
}

export function enqueueCategoryUpsert(
  queue: UserSyncQueue,
  category: AppCategory,
  sortOrder: number,
  options: { attemptedCloud?: boolean; now?: number } = {}
): UserSyncQueue {
  const existing = queue.categoryUpserts[category.id]
  const nextDeletes = { ...queue.categoryDeletes }
  delete nextDeletes[category.id]

  return {
    ...queue,
    categoryDeletes: nextDeletes,
    categoryUpserts: {
      ...queue.categoryUpserts,
      [category.id]: {
        category: { ...category, cloudId: category.cloudId ?? existing?.category.cloudId },
        sortOrder,
        updatedAt: options.now ?? Date.now(),
        attemptedCloud: Boolean(existing?.attemptedCloud || options.attemptedCloud),
      },
    },
  }
}

export function enqueueCategoryDelete(
  queue: UserSyncQueue,
  localId: string,
  cloudId?: string,
  now = Date.now()
): UserSyncQueue {
  const existingUpsert = queue.categoryUpserts[localId]
  const nextUpserts = { ...queue.categoryUpserts }
  delete nextUpserts[localId]

  const effectiveCloudId = cloudId ?? existingUpsert?.category.cloudId
  const needsRemoteDelete = Boolean(effectiveCloudId) || !existingUpsert || Boolean(existingUpsert.attemptedCloud)

  const nextDeletes = { ...queue.categoryDeletes }
  if (needsRemoteDelete) {
    nextDeletes[localId] = {
      localId,
      cloudId: effectiveCloudId,
      deletedAt: now,
    }
  }

  return {
    ...queue,
    categoryUpserts: nextUpserts,
    categoryDeletes: nextDeletes,
  }
}

export function enqueueSessionUpsert(
  queue: UserSyncQueue,
  session: AppSession,
  options: { attemptedCloud?: boolean; now?: number } = {}
): UserSyncQueue {
  const existing = queue.sessionUpserts[session.id]
  const nextDeletes = { ...queue.sessionDeletes }
  delete nextDeletes[session.id]

  return {
    ...queue,
    sessionDeletes: nextDeletes,
    sessionUpserts: {
      ...queue.sessionUpserts,
      [session.id]: {
        session: { ...session, cloudId: session.cloudId ?? existing?.session.cloudId },
        updatedAt: options.now ?? Date.now(),
        attemptedCloud: Boolean(existing?.attemptedCloud || options.attemptedCloud),
      },
    },
  }
}

export function enqueueSessionDelete(
  queue: UserSyncQueue,
  localId: string,
  cloudId?: string,
  now = Date.now()
): UserSyncQueue {
  const existingUpsert = queue.sessionUpserts[localId]
  const nextUpserts = { ...queue.sessionUpserts }
  delete nextUpserts[localId]

  const effectiveCloudId = cloudId ?? existingUpsert?.session.cloudId
  const needsRemoteDelete = Boolean(effectiveCloudId) || !existingUpsert || Boolean(existingUpsert.attemptedCloud)

  const nextDeletes = { ...queue.sessionDeletes }
  if (needsRemoteDelete) {
    nextDeletes[localId] = {
      localId,
      cloudId: effectiveCloudId,
      deletedAt: now,
    }
  }

  return {
    ...queue,
    sessionUpserts: nextUpserts,
    sessionDeletes: nextDeletes,
  }
}

export function enqueuePreferencesUpsert(
  queue: UserSyncQueue,
  preferences: AppPreferences
): UserSyncQueue {
  return {
    ...queue,
    preferences: { ...preferences },
  }
}

/**
 * Reconciles fetched cloud state with any un-flushed local mutations in the queue
 * so pending deletes don't resurrect and pending edits aren't overwritten.
 */
export function reconcileCloudWithPendingQueue(
  cloudSessions: AppSession[],
  cloudCategories: AppCategory[],
  cloudPrefs: AppPreferences | null,
  queue: UserSyncQueue
): {
  sessions: AppSession[]
  categories: AppCategory[]
  prefs: AppPreferences | null
} {
  const deletedCatLocalIds = new Set(Object.keys(queue.categoryDeletes))
  const deletedCatCloudIds = new Set(
    Object.values(queue.categoryDeletes)
      .map(d => d.cloudId)
      .filter((id): id is string => Boolean(id))
  )

  const catMap = new Map<string, AppCategory>()
  for (const c of cloudCategories) {
    if (deletedCatLocalIds.has(c.id)) continue
    if (c.cloudId && deletedCatCloudIds.has(c.cloudId)) continue
    catMap.set(c.id, c)
  }
  const pendingCats = Object.values(queue.categoryUpserts).sort((a, b) => a.sortOrder - b.sortOrder)
  for (const item of pendingCats) {
    const existing = catMap.get(item.category.id)
    catMap.set(item.category.id, {
      ...item.category,
      cloudId: item.category.cloudId ?? existing?.cloudId,
    })
  }

  const deletedSessionLocalIds = new Set(Object.keys(queue.sessionDeletes))
  const deletedSessionCloudIds = new Set(
    Object.values(queue.sessionDeletes)
      .map(d => d.cloudId)
      .filter((id): id is string => Boolean(id))
  )

  const sessionMap = new Map<string, AppSession>()
  for (const s of cloudSessions) {
    if (deletedSessionLocalIds.has(s.id)) continue
    if (s.cloudId && deletedSessionCloudIds.has(s.cloudId)) continue
    sessionMap.set(s.id, s)
  }
  const pendingSessions = Object.values(queue.sessionUpserts).sort((a, b) => b.session.start - a.session.start)
  for (const item of pendingSessions) {
    const existing = sessionMap.get(item.session.id)
    sessionMap.set(item.session.id, {
      ...item.session,
      cloudId: item.session.cloudId ?? existing?.cloudId,
    })
  }

  const mergedSessions = Array.from(sessionMap.values()).sort((a, b) => b.start - a.start)
  const mergedCategories = Array.from(catMap.values())

  return {
    sessions: mergedSessions,
    categories: mergedCategories,
    prefs: queue.preferences ?? cloudPrefs,
  }
}
