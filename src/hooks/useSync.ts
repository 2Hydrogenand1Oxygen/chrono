/**
 * useSync — sync state manager for cloud data with automatic offline mode & reconnect sync.
 *
 * Tracks: idle | loading | saving | synced | offline | error
 * - Switches cleanly to 'offline' (instead of surfacing network TypeErrors) when disconnected.
 * - Persists offline creates, updates, deletes, and preference changes locally.
 * - Automatically flushes pending changes and refreshes from Supabase on reconnection.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { User } from '@supabase/supabase-js'
import { supabase } from '../lib/supabase'
import {
  fetchSessions,
  fetchCategories,
  fetchPreferences,
  saveSession,
  upsertCategory,
  upsertPreferences,
  deleteSession,
  deleteCategory,
} from '../lib/db'
import type { AppSession, AppCategory, AppPreferences } from '../lib/db'
import {
  createEmptySyncQueue,
  enqueueCategoryDelete,
  enqueueCategoryUpsert,
  enqueuePreferencesUpsert,
  enqueueSessionDelete,
  enqueueSessionUpsert,
  getPendingSyncCount,
  isBrowserOnline,
  isNetworkError,
  readSyncQueue,
  reconcileCloudWithPendingQueue,
  writeSyncQueue,
  type UserSyncQueue,
} from '../lib/offlineSync'

export type SyncStatus = 'idle' | 'loading' | 'saving' | 'synced' | 'offline' | 'error'

export type SyncState = {
  status: SyncStatus
  errorMessage: string | null
  lastSynced: Date | null
  pendingCount: number
}

export type SyncActions = {
  refresh: () => Promise<void>
  pushSession: (session: AppSession) => Promise<string | null>
  pushCategory: (cat: AppCategory, sortOrder: number) => Promise<string | null>
  pushCategoryDelete: (cloudId?: string, localId?: string) => Promise<void>
  pushSessionDelete: (cloudId?: string, localId?: string) => Promise<void>
  pushPreferences: (prefs: AppPreferences) => Promise<void>
}

const RECONNECT_BACKOFF_MS = [4000, 8000, 15000, 30000]

export function useSync(
  user: User | null,
  onData: (sessions: AppSession[], categories: AppCategory[], prefs: AppPreferences | null) => void
): SyncState & SyncActions {
  const [status, setStatus] = useState<SyncStatus>(() => (isBrowserOnline() ? 'idle' : 'offline'))
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [lastSynced, setLastSynced] = useState<Date | null>(null)
  const [pendingCount, setPendingCount] = useState<number>(() =>
    user?.id ? getPendingSyncCount(readSyncQueue(user.id)) : 0
  )

  const isMounted = useRef(true)
  const userRef = useRef<User | null>(user)
  userRef.current = user

  const statusRef = useRef<SyncStatus>(status)
  statusRef.current = status

  const onDataRef = useRef(onData)
  onDataRef.current = onData

  const syncInFlightRef = useRef<Promise<void> | null>(null)
  const resyncRequestedRef = useRef(false)
  const retryAttemptRef = useRef(0)

  useEffect(() => {
    isMounted.current = true
    return () => {
      isMounted.current = false
    }
  }, [])

  const enterOfflineMode = useCallback(() => {
    statusRef.current = 'offline'
    if (!isMounted.current) return
    setStatus('offline')
    setErrorMessage(null)
  }, [])

  const mutateQueue = useCallback((uid: string, updater: (prev: UserSyncQueue) => UserSyncQueue): UserSyncQueue => {
    const next = updater(readSyncQueue(uid))
    writeSyncQueue(uid, next)
    if (isMounted.current && userRef.current?.id === uid) {
      setPendingCount(getPendingSyncCount(next))
    }
    return next
  }, [])

  useEffect(() => {
    if (!user?.id) {
      setPendingCount(0)
      setStatus(isBrowserOnline() ? 'idle' : 'offline')
      setErrorMessage(null)
      return
    }
    setPendingCount(getPendingSyncCount(readSyncQueue(user.id)))
  }, [user?.id])

  const ensureAuthSession = useCallback(async () => {
    const { data, error } = await supabase.auth.getSession()
    if (error) {
      if (isNetworkError(error)) throw error
    }
    const expiresAtMs = (data?.session?.expires_at ?? 0) * 1000
    if (!data?.session || (expiresAtMs > 0 && expiresAtMs <= Date.now() + 15_000)) {
      const { error: refreshErr } = await supabase.auth.refreshSession()
      if (refreshErr && isNetworkError(refreshErr)) {
        throw refreshErr
      }
    }
  }, [])

  const flushQueue = useCallback(async (uid: string): Promise<void> => {
    const initialQueue = readSyncQueue(uid)
    if (getPendingSyncCount(initialQueue) === 0) return

    // 1. Category upserts (ordered by sortOrder)
    const catUpserts = Object.entries(initialQueue.categoryUpserts).sort(
      (a, b) => a[1].sortOrder - b[1].sortOrder
    )
    for (const [localId, item] of catUpserts) {
      if (!isBrowserOnline()) throw new TypeError('Failed to fetch')
      await upsertCategory(item.category, item.sortOrder, uid)
      mutateQueue(uid, q => {
        const current = q.categoryUpserts[localId]
        if (!current || current.updatedAt !== item.updatedAt) return q
        const nextUpserts = { ...q.categoryUpserts }
        delete nextUpserts[localId]
        return { ...q, categoryUpserts: nextUpserts }
      })
    }

    // 2. Category deletes
    const catDeletes = Object.entries(readSyncQueue(uid).categoryDeletes)
    for (const [localId, del] of catDeletes) {
      if (!isBrowserOnline()) throw new TypeError('Failed to fetch')
      await deleteCategory(del.cloudId, del.localId)
      mutateQueue(uid, q => {
        const current = q.categoryDeletes[localId]
        if (!current || current.deletedAt !== del.deletedAt) return q
        const nextDeletes = { ...q.categoryDeletes }
        delete nextDeletes[localId]
        return { ...q, categoryDeletes: nextDeletes }
      })
    }

    // 3. Session upserts (fetch latest categories so newly synced category cloudIds resolve)
    const sessionUpserts = Object.entries(readSyncQueue(uid).sessionUpserts)
    if (sessionUpserts.length > 0) {
      if (!isBrowserOnline()) throw new TypeError('Failed to fetch')
      const cloudCategories = await fetchCategories()
      for (const [localId, item] of sessionUpserts) {
        if (!isBrowserOnline()) throw new TypeError('Failed to fetch')
        await saveSession(item.session, cloudCategories, uid, { updateIfExists: true })
        mutateQueue(uid, q => {
          const current = q.sessionUpserts[localId]
          if (!current || current.updatedAt !== item.updatedAt) return q
          const nextUpserts = { ...q.sessionUpserts }
          delete nextUpserts[localId]
          return { ...q, sessionUpserts: nextUpserts }
        })
      }
    }

    // 4. Session deletes
    const sessionDeletes = Object.entries(readSyncQueue(uid).sessionDeletes)
    for (const [localId, del] of sessionDeletes) {
      if (!isBrowserOnline()) throw new TypeError('Failed to fetch')
      await deleteSession(del.cloudId, del.localId)
      mutateQueue(uid, q => {
        const current = q.sessionDeletes[localId]
        if (!current || current.deletedAt !== del.deletedAt) return q
        const nextDeletes = { ...q.sessionDeletes }
        delete nextDeletes[localId]
        return { ...q, sessionDeletes: nextDeletes }
      })
    }

    // 5. Preferences
    const pendingPrefs = readSyncQueue(uid).preferences
    if (pendingPrefs) {
      if (!isBrowserOnline()) throw new TypeError('Failed to fetch')
      await upsertPreferences(pendingPrefs, uid)
      mutateQueue(uid, q => {
        if (!q.preferences || JSON.stringify(q.preferences) !== JSON.stringify(pendingPrefs)) return q
        return { ...q, preferences: null }
      })
    }
  }, [mutateQueue])

  const refresh = useCallback(async (): Promise<void> => {
    const activeUser = userRef.current
    if (!activeUser) return

    if (!isBrowserOnline()) {
      enterOfflineMode()
      return
    }

    if (syncInFlightRef.current) {
      resyncRequestedRef.current = true
      return syncInFlightRef.current
    }

    const run = (async () => {
      const uid = activeUser.id
      const startingQueue = readSyncQueue(uid)
      const hasPending = getPendingSyncCount(startingQueue) > 0

      if (isMounted.current) {
        setStatus(hasPending ? 'saving' : 'loading')
        setErrorMessage(null)
      }

      try {
        await ensureAuthSession()

        if (hasPending) {
          await flushQueue(uid)
        }

        const [rawCategories, prefs] = await Promise.all([
          fetchCategories(),
          fetchPreferences(),
        ])
        const sessions = await fetchSessions(rawCategories)

        // If user edited anything concurrently while refresh was running, overlay queue cleanly
        const remainingQueue = readSyncQueue(uid)
        const reconciled = getPendingSyncCount(remainingQueue) > 0
          ? reconcileCloudWithPendingQueue(sessions, rawCategories, prefs, remainingQueue)
          : { sessions, categories: rawCategories, prefs }

        if (isMounted.current && userRef.current?.id === uid) {
          onDataRef.current(reconciled.sessions, reconciled.categories, reconciled.prefs)
          setPendingCount(getPendingSyncCount(remainingQueue))
          setStatus('synced')
          setErrorMessage(null)
          setLastSynced(new Date())
          retryAttemptRef.current = 0
        }
      } catch (err) {
        if (isNetworkError(err) || !isBrowserOnline()) {
          enterOfflineMode()
        } else if (isMounted.current && userRef.current?.id === uid) {
          setStatus('error')
          setErrorMessage((err as Error).message || 'Sync failed')
        }
      } finally {
        syncInFlightRef.current = null
        if (resyncRequestedRef.current) {
          resyncRequestedRef.current = false
          if (isMounted.current && userRef.current && isBrowserOnline()) {
            void refresh()
          }
        }
      }
    })()

    syncInFlightRef.current = run
    return run
  }, [ensureAuthSession, enterOfflineMode, flushQueue])

  // Auto-refresh on login, window focus, and tab becoming visible
  useEffect(() => {
    if (!user) return
    refresh()

    const onFocus = () => {
      if (isBrowserOnline()) refresh()
    }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && isBrowserOnline()) {
        refresh()
      }
    }

    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [user, refresh])

  // Browser online/offline event listeners
  useEffect(() => {
    const goOffline = () => {
      retryAttemptRef.current = 0
      enterOfflineMode()
    }
    const goOnline = () => {
      retryAttemptRef.current = 0
      if (userRef.current) {
        refresh()
      } else if (isMounted.current) {
        setStatus('idle')
        setErrorMessage(null)
      }
    }

    window.addEventListener('offline', goOffline)
    window.addEventListener('online', goOnline)
    return () => {
      window.removeEventListener('offline', goOffline)
      window.removeEventListener('online', goOnline)
    }
  }, [enterOfflineMode, refresh])

  // Automatic reconnect probe while in offline mode (handles LAN/router drops where navigator.onLine stays true)
  useEffect(() => {
    if (!user || status !== 'offline') return
    let cancelled = false
    let timerId: number | null = null

    const scheduleNext = () => {
      if (cancelled) return
      const delay = RECONNECT_BACKOFF_MS[Math.min(retryAttemptRef.current, RECONNECT_BACKOFF_MS.length - 1)]
      timerId = window.setTimeout(async () => {
        if (cancelled || !isMounted.current || !userRef.current) return
        if (document.visibilityState !== 'hidden' && isBrowserOnline()) {
          try {
            await ensureAuthSession()
            const { error } = await supabase.from('categories').select('id').limit(1)
            if (!error || !isNetworkError(error)) {
              retryAttemptRef.current = 0
              if (!cancelled) void refresh()
              return
            }
          } catch (err) {
            if (!isNetworkError(err)) {
              retryAttemptRef.current = 0
              if (!cancelled) void refresh()
              return
            }
          }
          retryAttemptRef.current = Math.min(retryAttemptRef.current + 1, RECONNECT_BACKOFF_MS.length - 1)
        }
        scheduleNext()
      }, delay)
    }

    scheduleNext()
    return () => {
      cancelled = true
      if (timerId !== null) window.clearTimeout(timerId)
    }
  }, [user, status, ensureAuthSession, refresh])

  const pushSession = useCallback(async (session: AppSession): Promise<string | null> => {
    const activeUser = userRef.current
    if (!activeUser) return null
    const uid = activeUser.id
    const opTs = Date.now()
    const online = isBrowserOnline()

    mutateQueue(uid, q => enqueueSessionUpsert(q, session, { attemptedCloud: online, now: opTs }))

    if (!online) {
      enterOfflineMode()
      return null
    }

    if (isMounted.current && statusRef.current !== 'offline') {
      statusRef.current = 'saving'
      setStatus('saving')
      setErrorMessage(null)
    }

    try {
      // Ensure category exists in cloud first if it was queued offline
      const currentQueue = readSyncQueue(uid)
      const queuedCat = session.category ? currentQueue.categoryUpserts[session.category] : undefined
      if (queuedCat) {
        await upsertCategory(queuedCat.category, queuedCat.sortOrder, uid)
        mutateQueue(uid, q => {
          const cur = q.categoryUpserts[queuedCat.category.id]
          if (!cur || cur.updatedAt !== queuedCat.updatedAt) return q
          const next = { ...q.categoryUpserts }
          delete next[queuedCat.category.id]
          return { ...q, categoryUpserts: next }
        })
      }

      const cats = await fetchCategories()
      const id = await saveSession(session, cats, uid, { updateIfExists: true })

      const remaining = mutateQueue(uid, q => {
        const cur = q.sessionUpserts[session.id]
        if (!cur || cur.updatedAt !== opTs) return q
        const next = { ...q.sessionUpserts }
        delete next[session.id]
        return { ...q, sessionUpserts: next }
      })

      if (isMounted.current) {
        setStatus('synced')
        setErrorMessage(null)
        setLastSynced(new Date())
        retryAttemptRef.current = 0
      }

      if (getPendingSyncCount(remaining) > 0) {
        void refresh()
      }
      return id
    } catch (err) {
      if (isNetworkError(err) || !isBrowserOnline()) {
        enterOfflineMode()
      } else {
        mutateQueue(uid, q => {
          const cur = q.sessionUpserts[session.id]
          if (!cur || cur.updatedAt !== opTs) return q
          const next = { ...q.sessionUpserts }
          delete next[session.id]
          return { ...q, sessionUpserts: next }
        })
        if (isMounted.current) {
          setStatus('error')
          setErrorMessage((err as Error).message)
        }
      }
      return null
    }
  }, [enterOfflineMode, mutateQueue, refresh])

  const pushCategory = useCallback(async (cat: AppCategory, sortOrder: number): Promise<string | null> => {
    const activeUser = userRef.current
    if (!activeUser) return null
    const uid = activeUser.id
    const opTs = Date.now()
    const online = isBrowserOnline()

    mutateQueue(uid, q => enqueueCategoryUpsert(q, cat, sortOrder, { attemptedCloud: online, now: opTs }))

    if (!online) {
      enterOfflineMode()
      return null
    }

    if (isMounted.current && statusRef.current !== 'offline') {
      statusRef.current = 'saving'
      setStatus('saving')
      setErrorMessage(null)
    }

    try {
      const id = await upsertCategory(cat, sortOrder, uid)
      const remaining = mutateQueue(uid, q => {
        const cur = q.categoryUpserts[cat.id]
        if (!cur || cur.updatedAt !== opTs) return q
        const next = { ...q.categoryUpserts }
        delete next[cat.id]
        return { ...q, categoryUpserts: next }
      })

      if (isMounted.current) {
        setStatus('synced')
        setErrorMessage(null)
        setLastSynced(new Date())
        retryAttemptRef.current = 0
      }

      if (getPendingSyncCount(remaining) > 0) {
        void refresh()
      }
      return id
    } catch (err) {
      if (isNetworkError(err) || !isBrowserOnline()) {
        enterOfflineMode()
      } else {
        mutateQueue(uid, q => {
          const cur = q.categoryUpserts[cat.id]
          if (!cur || cur.updatedAt !== opTs) return q
          const next = { ...q.categoryUpserts }
          delete next[cat.id]
          return { ...q, categoryUpserts: next }
        })
        if (isMounted.current) {
          setStatus('error')
          setErrorMessage((err as Error).message)
        }
      }
      return null
    }
  }, [enterOfflineMode, mutateQueue, refresh])

  const pushCategoryDelete = useCallback(async (cloudId?: string, localId?: string): Promise<void> => {
    const activeUser = userRef.current
    if (!activeUser) return
    const uid = activeUser.id
    const key = localId || cloudId
    if (!key) return
    const delTs = Date.now()

    const updatedQueue = mutateQueue(uid, q => enqueueCategoryDelete(q, key, cloudId, delTs))
    const pendingDelete = updatedQueue.categoryDeletes[key]

    if (!pendingDelete) {
      // Cancelled a purely offline unsynced category; nothing to delete remotely
      if (isBrowserOnline() && getPendingSyncCount(updatedQueue) > 0) {
        void refresh()
      }
      return
    }

    if (!isBrowserOnline()) {
      enterOfflineMode()
      return
    }

    try {
      await deleteCategory(pendingDelete.cloudId, pendingDelete.localId)
      mutateQueue(uid, q => {
        const cur = q.categoryDeletes[key]
        if (!cur || cur.deletedAt !== delTs) return q
        const next = { ...q.categoryDeletes }
        delete next[key]
        return { ...q, categoryDeletes: next }
      })
      if (isMounted.current) {
        setStatus('synced')
        setErrorMessage(null)
        setLastSynced(new Date())
      }
    } catch (err) {
      if (isNetworkError(err) || !isBrowserOnline()) {
        enterOfflineMode()
      } else {
        mutateQueue(uid, q => {
          const cur = q.categoryDeletes[key]
          if (!cur || cur.deletedAt !== delTs) return q
          const next = { ...q.categoryDeletes }
          delete next[key]
          return { ...q, categoryDeletes: next }
        })
        if (isMounted.current) {
          setStatus('error')
          setErrorMessage((err as Error).message)
        }
      }
    }
  }, [enterOfflineMode, mutateQueue, refresh])

  const pushSessionDelete = useCallback(async (cloudId?: string, localId?: string): Promise<void> => {
    const activeUser = userRef.current
    if (!activeUser) return
    const uid = activeUser.id
    const key = localId || cloudId
    if (!key) return
    const delTs = Date.now()

    const updatedQueue = mutateQueue(uid, q => enqueueSessionDelete(q, key, cloudId, delTs))
    const pendingDelete = updatedQueue.sessionDeletes[key]

    if (!pendingDelete) {
      if (isBrowserOnline() && getPendingSyncCount(updatedQueue) > 0) {
        void refresh()
      }
      return
    }

    if (!isBrowserOnline()) {
      enterOfflineMode()
      return
    }

    try {
      await deleteSession(pendingDelete.cloudId, pendingDelete.localId)
      mutateQueue(uid, q => {
        const cur = q.sessionDeletes[key]
        if (!cur || cur.deletedAt !== delTs) return q
        const next = { ...q.sessionDeletes }
        delete next[key]
        return { ...q, sessionDeletes: next }
      })
      if (isMounted.current) {
        setStatus('synced')
        setErrorMessage(null)
        setLastSynced(new Date())
      }
    } catch (err) {
      if (isNetworkError(err) || !isBrowserOnline()) {
        enterOfflineMode()
      } else {
        mutateQueue(uid, q => {
          const cur = q.sessionDeletes[key]
          if (!cur || cur.deletedAt !== delTs) return q
          const next = { ...q.sessionDeletes }
          delete next[key]
          return { ...q, sessionDeletes: next }
        })
        if (isMounted.current) {
          setStatus('error')
          setErrorMessage((err as Error).message)
        }
      }
    }
  }, [enterOfflineMode, mutateQueue, refresh])

  const pushPreferences = useCallback(async (prefs: AppPreferences): Promise<void> => {
    const activeUser = userRef.current
    if (!activeUser) return
    const uid = activeUser.id

    if (!isBrowserOnline()) {
      mutateQueue(uid, q => enqueuePreferencesUpsert(q, prefs))
      enterOfflineMode()
      return
    }

    try {
      await upsertPreferences(prefs, uid)
      mutateQueue(uid, q => (q.preferences ? { ...q, preferences: null } : q))
    } catch (err) {
      if (isNetworkError(err) || !isBrowserOnline()) {
        mutateQueue(uid, q => enqueuePreferencesUpsert(q, prefs))
        enterOfflineMode()
      }
      // non-network preference sync failures remain silent — localStorage still works
    }
  }, [enterOfflineMode, mutateQueue])

  return {
    status,
    errorMessage,
    lastSynced,
    pendingCount,
    refresh,
    pushSession,
    pushCategory,
    pushCategoryDelete,
    pushSessionDelete,
    pushPreferences,
  }
}

export { createEmptySyncQueue }
