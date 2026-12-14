/**
 * Database helper functions — all Supabase read/write operations.
 * Every function expects an authenticated supabase client.
 */

import { supabase } from './supabase'
import type { DbSession, DbCategory, DbUserPreferences } from './database.types'
import { isNetworkError } from './offlineSync'
import type { FocusIntervalMetadata } from './focusSession'
import { normalizeFocusPreferences, type FocusPreferences } from './focusReminders'

// ── App-side types (mirror App.tsx) ─────────────────────────────────────────
export type AppSession = {
  id: string
  start: number       // Unix ms
  end: number         // Unix ms
  duration: number    // seconds
  category: string    // local category id or empty
  subcategory: string
  source: 'stopwatch' | 'timer' | 'manual' | 'focus' | 'break'
  notes?: string
  cloudId?: string    // Supabase UUID if synced
  parentSessionId?: string
  focusMetadata?: FocusIntervalMetadata
}

export type AppCategory = {
  id: string          // local id (8-char random or UUID)
  name: string
  color: string
  subs: string[]
  cloudId?: string    // Supabase UUID if synced
}

export type AppPreferences = {
  theme: 'light' | 'dark'
  dailyGoalHours: number
  dayStartHour?: number
  weekStartsOn?: 'monday' | 'sunday'
  focusSettings?: FocusPreferences
}

// ── Conversion helpers ───────────────────────────────────────────────────────

function dbSessionToApp(
  row: DbSession,
  categories: AppCategory[]
): AppSession {
  // Map cloud category UUID back to the local category id
  const cat = categories.find(c => c.cloudId === row.category_id)
  return {
    id: row.local_id ?? row.id,
    cloudId: row.id,
    start: new Date(row.start_time).getTime(),
    end: new Date(row.end_time).getTime(),
    duration: row.duration,
    category: cat?.id ?? '',
    subcategory: row.subcategory ?? '',
    source: row.tracking_type,
    notes: row.notes ?? undefined,
    parentSessionId: (row as any).parent_session_id ?? undefined,
    focusMetadata: (row as any).focus_metadata ?? undefined,
  }
}

function dbCategoryToApp(row: DbCategory): AppCategory {
  return {
    id: row.local_id ?? row.id,
    cloudId: row.id,
    name: row.name,
    color: row.color,
    subs: row.subs ?? [],
  }
}

// ── Auth user helper ─────────────────────────────────────────────────────────

/**
 * Resolves the authenticated user ID without making an unnecessary network
 * round-trip to /auth/v1/user (which throws null user when offline).
 */
async function getAuthenticatedUserId(fallbackUserId?: string): Promise<string> {
  if (fallbackUserId) {
    return fallbackUserId
  }
  const { data: sessionData, error: sessionError } = await supabase.auth.getSession()
  const sessionUid = sessionData?.session?.user?.id
  if (sessionUid) return sessionUid
  if (sessionError && isNetworkError(sessionError)) {
    throw sessionError
  }

  const { data: userData, error: userError } = await supabase.auth.getUser()
  if (userError) throw userError
  if (!userData.user) throw new Error('Not authenticated')
  return userData.user.id
}

// ── Sessions ─────────────────────────────────────────────────────────────────

// Schema capability flags (memoized to prevent schema cache errors on unmigrated databases)
let supportsParentSessionId: boolean | null = null
let supportsFocusTrackingType: boolean | null = null
let supportsFocusMetadata: boolean | null = null

/**
 * Probes the remote Supabase PostgreSQL schema once to check if 'parent_session_id' exists.
 * Never caches false on transient network failures.
 */
export async function checkParentSessionIdSupport(): Promise<boolean> {
  if (supportsParentSessionId !== null) return supportsParentSessionId
  const { error } = await supabase.from('sessions').select('parent_session_id').limit(1)
  if (!error) {
    supportsParentSessionId = true
    return true
  }
  if (isNetworkError(error)) {
    throw error
  }
  supportsParentSessionId = false
  return false
}

export async function checkFocusMetadataSupport(): Promise<boolean> {
  if (supportsFocusMetadata !== null) return supportsFocusMetadata
  const { error } = await supabase.from('sessions').select('focus_metadata').limit(1)
  if (!error) {
    supportsFocusMetadata = true
    return true
  }
  if (isNetworkError(error)) {
    throw error
  }
  supportsFocusMetadata = false
  return false
}

export async function fetchSessions(categories: AppCategory[]): Promise<AppSession[]> {
  const { data, error } = await supabase
    .from('sessions')
    .select('*')
    .order('start_time', { ascending: false })

  if (error) throw error
  return (data as DbSession[]).map(row => dbSessionToApp(row, categories))
}

export async function saveSession(
  session: AppSession,
  categories: AppCategory[],
  userId?: string,
  options?: { updateIfExists?: boolean }
): Promise<string> {
  const cat = categories.find(c => c.id === session.category)
  const { data: existing, error: existingErr } = await supabase
    .from('sessions')
    .select('id')
    .eq('local_id', session.id)
    .maybeSingle()

  if (existingErr) throw existingErr

  if (existing) {
    if (options?.updateIfExists) {
      if (supportsFocusMetadata === null && session.focusMetadata) {
        await checkFocusMetadataSupport()
      }
      const updatePayload: Record<string, unknown> = {
        start_time: new Date(session.start).toISOString(),
        end_time: new Date(session.end).toISOString(),
        duration: session.duration,
        category_id: cat?.cloudId ?? null,
        subcategory: session.subcategory || null,
        notes: session.notes ?? null,
        updated_at: new Date().toISOString(),
      }
      if (session.focusMetadata && supportsFocusMetadata === true) {
        updatePayload.focus_metadata = session.focusMetadata
      }
      let { error: updateErr } = await supabase
        .from('sessions')
        .update(updatePayload as any)
        .eq('id', existing.id as string)
      if (updateErr && (updateErr.message?.includes('focus_metadata') || updateErr.code === 'PGRST204')) {
        supportsFocusMetadata = false
        delete updatePayload.focus_metadata
        const retryRes = await supabase
          .from('sessions')
          .update(updatePayload as any)
          .eq('id', existing.id as string)
        updateErr = retryRes.error
      }
      if (updateErr) throw updateErr
    }
    return existing.id as string
  }

  const uid = await getAuthenticatedUserId(userId)

  // Proactively check if remote DB schema supports parent_session_id and focus_metadata
  if (supportsParentSessionId === null) {
    await checkParentSessionIdSupport()
  }
  if (supportsFocusMetadata === null && session.focusMetadata) {
    await checkFocusMetadataSupport()
  }

  const tryInsert = async (includeParent: boolean, allowFocusType: boolean, includeMetadata: boolean) => {
    let trackingType = session.source
    let notes = session.notes ?? null

    // If remote DB constraint doesn't allow 'focus' or 'break', map to 'timer' with semantic note
    if (!allowFocusType && (trackingType === 'focus' || trackingType === 'break')) {
      const tag = trackingType === 'focus' ? '[Focus]' : '[Break]'
      notes = notes ? `${tag} ${notes}` : tag
      trackingType = 'timer'
    }

    const payload: Record<string, any> = {
      id: crypto.randomUUID(),
      user_id: uid,
      local_id: session.id,
      start_time: new Date(session.start).toISOString(),
      end_time: new Date(session.end).toISOString(),
      duration: session.duration,
      tracking_type: trackingType,
      category_id: cat?.cloudId ?? null,
      subcategory: session.subcategory || null,
      notes,
    }

    // Only include parent_session_id if supported by the remote database schema
    if (includeParent && session.parentSessionId && supportsParentSessionId !== false) {
      payload.parent_session_id = session.parentSessionId
    }
    if (includeMetadata && session.focusMetadata && supportsFocusMetadata !== false) {
      payload.focus_metadata = session.focusMetadata
    }

    return await supabase
      .from('sessions')
      .insert(payload as any)
      .select('id')
      .single()
  }

  const wantParent = supportsParentSessionId === true && !!session.parentSessionId
  const wantFocus = supportsFocusTrackingType !== false
  const wantMetadata = supportsFocusMetadata === true && !!session.focusMetadata

  let { data, error } = await tryInsert(wantParent, wantFocus, wantMetadata)

  // Fallback 1: If parent_session_id or focus_metadata was sent but column doesn't exist in schema cache
  if (error && (error.message?.includes('focus_metadata') || error.code === 'PGRST204')) {
    if (error.message?.includes('focus_metadata')) supportsFocusMetadata = false
    if (error.message?.includes('parent_session_id')) supportsParentSessionId = false
    const res = await tryInsert(supportsParentSessionId === true && !!session.parentSessionId, wantFocus, false)
    data = res.data
    error = res.error
  } else if (!error && wantMetadata) {
    supportsFocusMetadata = true
  }

  if (error && (error.message?.includes('parent_session_id') || error.code === 'PGRST204')) {
    supportsParentSessionId = false
    const res = await tryInsert(false, wantFocus, supportsFocusMetadata === true && !!session.focusMetadata)
    data = res.data
    error = res.error
  } else if (!error && wantParent) {
    supportsParentSessionId = true
  }

  // Fallback 2: If tracking_type check constraint fails for 'focus' or 'break'
  if (error && (error.message?.includes('tracking_type') || error.message?.includes('check constraint') || error.code === '23514')) {
    supportsFocusTrackingType = false
    const res = await tryInsert(supportsParentSessionId === true, false, supportsFocusMetadata === true && !!session.focusMetadata)
    data = res.data
    error = res.error
  } else if (!error && (session.source === 'focus' || session.source === 'break')) {
    supportsFocusTrackingType = true
  }

  // Fallback 3: Both parent_session_id and focus tracking type unmigrated
  if (error && (error.message?.includes('parent_session_id') || error.code === 'PGRST204')) {
    supportsParentSessionId = false
    const res = await tryInsert(false, false, false)
    data = res.data
    error = res.error
  }

  if (error) throw error
  return (data as { id: string }).id
}

export async function deleteSession(cloudId?: string, localId?: string): Promise<void> {
  if (cloudId) {
    const { error } = await supabase.from('sessions').delete().eq('id', cloudId)
    if (error) throw error
    return
  }
  if (localId) {
    const { error } = await supabase.from('sessions').delete().eq('local_id', localId)
    if (error) throw error
  }
}

// ── Categories ───────────────────────────────────────────────────────────────

export async function fetchCategories(): Promise<AppCategory[]> {
  const { data, error } = await supabase
    .from('categories')
    .select('*')
    .order('sort_order', { ascending: true })

  if (error) throw error
  return (data as DbCategory[]).map(dbCategoryToApp)
}

export async function upsertCategory(
  cat: AppCategory,
  sortOrder: number,
  userId?: string
): Promise<string> {
  const uid = await getAuthenticatedUserId(userId)

  if (cat.cloudId) {
    // Update existing
    const { error } = await supabase
      .from('categories')
      .update({
        name: cat.name,
        color: cat.color,
        subs: cat.subs,
        sort_order: sortOrder,
        updated_at: new Date().toISOString(),
      })
      .eq('id', cat.cloudId)
    if (error) throw error
    return cat.cloudId
  }

  // Check if already exists by local_id
  const { data: existing, error: existingErr } = await supabase
    .from('categories')
    .select('id')
    .eq('local_id', cat.id)
    .maybeSingle()

  if (existingErr) throw existingErr

  if (existing) {
    const { error: updateErr } = await supabase.from('categories').update({
      name: cat.name,
      color: cat.color,
      subs: cat.subs,
      sort_order: sortOrder,
      updated_at: new Date().toISOString(),
    }).eq('id', existing.id as string)
    if (updateErr) throw updateErr
    return existing.id as string
  }

  const { data, error } = await supabase
    .from('categories')
    .insert({
      id: crypto.randomUUID(),
      user_id: uid,
      local_id: cat.id,
      name: cat.name,
      color: cat.color,
      subs: cat.subs,
      sort_order: sortOrder,
    })
    .select('id')
    .single()

  if (error) throw error
  return (data as { id: string }).id
}

export async function deleteCategory(cloudId?: string, localId?: string): Promise<void> {
  if (cloudId) {
    const { error } = await supabase.from('categories').delete().eq('id', cloudId)
    if (error) throw error
    return
  }
  if (localId) {
    const { error } = await supabase.from('categories').delete().eq('local_id', localId)
    if (error) throw error
  }
}

// ── User Preferences ─────────────────────────────────────────────────────────

export async function fetchPreferences(): Promise<AppPreferences | null> {
  const { data, error } = await supabase
    .from('user_preferences')
    .select('*')
    .maybeSingle()

  if (error) throw error
  if (!data) return null
  const row = data as DbUserPreferences
  return {
    theme: row.theme,
    dailyGoalHours: row.daily_goal_hours,
    dayStartHour: typeof row.day_start_hour === 'number' ? row.day_start_hour : 0,
    weekStartsOn: row.week_start === 'sunday' ? 'sunday' : 'monday',
    focusSettings: row.focus_settings && typeof row.focus_settings === 'object'
      ? normalizeFocusPreferences(row.focus_settings)
      : undefined,
  }
}

export async function upsertPreferences(prefs: AppPreferences, userId?: string): Promise<void> {
  const uid = await getAuthenticatedUserId(userId)
  const payload: Record<string, unknown> = {
    user_id: uid,
    theme: prefs.theme,
    daily_goal_hours: prefs.dailyGoalHours,
    updated_at: new Date().toISOString(),
  }

  if (typeof prefs.dayStartHour === 'number') {
    payload.day_start_hour = prefs.dayStartHour
  }
  if (prefs.weekStartsOn) {
    payload.week_start = prefs.weekStartsOn
  }
  if (prefs.focusSettings) {
    payload.focus_settings = normalizeFocusPreferences(prefs.focusSettings)
  }

  const { error } = await supabase.from('user_preferences').upsert(
    payload as any,
    { onConflict: 'user_id' }
  )

  if (error) {
    if (isNetworkError(error)) throw error
    // First fallback: keep day_start_hour & week_start while omitting focus_settings if unmigrated
    if (payload.focus_settings) {
      const withoutFocus = { ...payload }
      delete withoutFocus.focus_settings
      const { error: errWithoutFocus } = await supabase.from('user_preferences').upsert(
        withoutFocus as any,
        { onConflict: 'user_id' }
      )
      if (!errWithoutFocus) return
      if (isNetworkError(errWithoutFocus)) throw errWithoutFocus
    }
    // Second fallback: core schema only
    const fallback = {
      user_id: uid,
      theme: prefs.theme,
      daily_goal_hours: prefs.dailyGoalHours,
      updated_at: new Date().toISOString(),
    }
    const { error: err2 } = await supabase.from('user_preferences').upsert(
      fallback,
      { onConflict: 'user_id' }
    )
    if (err2) throw err2
  }
}
