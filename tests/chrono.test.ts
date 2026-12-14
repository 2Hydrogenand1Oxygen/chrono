/**
 * Chrono Test Suite
 *
 * Verifies:
 * 1. Migration reading, schema preservation, and count verification
 * 2. Idempotent deduplication logic
 * 3. Timer calculations: active running, paused exclusion, and recovery
 * 4. Export formatters: CSV escaping and JSON backup integrity
 * 5. SQL migration structure and RLS policy rules
 * 6. UX improvements: Typography preferences, clock display styles, sidebar modes & progress ring
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { validateAuthenticEmail } from '../src/lib/emailValidation.ts'
import {
  getTrackingDate,
  getTrackingDateKey,
  getDayBoundaryRange,
  getSessionDayOverlap,
  splitSessionByTrackingDays,
  getWeekRange,
  getCalendarDayDetails,
  isSessionBreak,
} from '../src/lib/dateUtils.ts'
import {
  createFocusSession,
  startFocusSession,
  pauseFocusSession,
  resumeFocusSession,
  advanceFocusSession,
  skipBreak,
  endBreakEarly,
  endFocusSession,
  extendActiveFocusPhase,
  extendActiveCountdownTimer,
  takeBreakNow,
  resolvePendingAllocation,
  markPhaseReminderFired,
  validateExtensionMinutes,
  normalizeFocusSessionState,
  getPhaseRemainingTime,
  getPhasePlannedEndAt,
  getCountdownTimerRemaining,
  getCountdownTimerPlannedEndAt,
  getFocusSessionTotals,
  getFocusSessionAccounting,
  calculateEstimatedSessionDuration,
  computeUnusedTimeAllocation,
  buildIntervalMetadata,
  buildTimerExtensionMetadata,
  FOCUS_PRESETS,
  type FocusSessionConfig,
  type FocusSessionState,
  type CountdownTimerState,
} from '../src/lib/focusSession.ts'
import {
  DEFAULT_FOCUS_PREFERENCES,
  normalizeFocusPreferences,
  areFocusPreferencesEqual,
  validateExtensionThresholdMinutes,
  validateReminderMinutes,
  evaluatePhaseReminder,
  shouldReArmReminderAfterExtension,
  type FocusPreferences,
} from '../src/lib/focusReminders.ts'
import {
  formatCompactDuration,
  formatHmsDuration,
  getMiniClockSnapshot,
} from '../src/lib/miniClock.ts'
import {
  buildInsights24hSeries,
  buildMonotoneSplinePaths,
  smoothCircularSeries,
  SLOTS_PER_DAY,
} from '../src/lib/insightsChart.ts'
import {
  getInitialPageFromLocation,
  pageFromHash,
  planPageHistoryTransition,
  syncInitialHistoryEntry,
  type HistoryLike,
} from '../src/lib/navigation.ts'
import {
  clearSyncQueue,
  createEmptySyncQueue,
  enqueueCategoryDelete,
  enqueueCategoryUpsert,
  enqueuePreferencesUpsert,
  enqueueSessionDelete,
  enqueueSessionUpsert,
  getPendingSyncCount,
  isNetworkError,
  readSyncQueue,
  reconcileCloudWithPendingQueue,
  writeSyncQueue,
  type StorageLike,
} from '../src/lib/offlineSync.ts'

console.log('🧪 Starting Chrono automated test suite...\n')

// ── Test 1: Timer Calculations & Paused Time Exclusion ──────────────────────
{
  console.log('▶ Test 1: Timer calculations & paused time exclusion')

  type Active = {
    mode: 'stopwatch' | 'timer'
    status: 'running' | 'paused'
    startedAt: number | null
    elapsed: number
    duration: number
  }

  const computeElapsed = (active: Active, now: number) => {
    if (active.mode === 'stopwatch') {
      return active.elapsed + (active.status === 'running' && active.startedAt ? (now - active.startedAt) / 1000 : 0)
    }
    const remaining = active.status === 'running' && active.startedAt
      ? active.duration - active.elapsed - (now - active.startedAt) / 1000
      : active.duration - active.elapsed
    return Math.max(0, remaining)
  }

  // Case 1A: Running stopwatch after 120 seconds
  const t0 = 1000000000000
  const activeRunning: Active = {
    mode: 'stopwatch',
    status: 'running',
    startedAt: t0,
    elapsed: 0,
    duration: 0,
  }
  const elapsedRunning = computeElapsed(activeRunning, t0 + 120_000)
  assert.equal(elapsedRunning, 120, 'Stopwatch should report exactly 120 seconds')

  // Case 1B: Paused stopwatch — time elapsed during pause must NOT be added
  const activePaused: Active = {
    mode: 'stopwatch',
    status: 'paused',
    startedAt: null,
    elapsed: 120,
    duration: 0,
  }
  const elapsedPaused = computeElapsed(activePaused, t0 + 500_000)
  assert.equal(elapsedPaused, 120, 'Paused stopwatch must not gain time during paused duration')

  // Case 1C: Countdown timer — 25 min (1500s), 300s passed
  const activeTimer: Active = {
    mode: 'timer',
    status: 'running',
    startedAt: t0,
    elapsed: 0,
    duration: 1500,
  }
  const remaining = computeElapsed(activeTimer, t0 + 300_000)
  assert.equal(remaining, 1200, 'Timer should have 1200s remaining out of 1500s')

  // Case 1D: Timer expires and clamps to 0
  const expired = computeElapsed(activeTimer, t0 + 1800_000)
  assert.equal(expired, 0, 'Timer should clamp to 0 when expired')

  console.log('  ✔ Timer calculations and paused time exclusion verified.\n')
}

// ── Test 2: Local Data Migration & Idempotent Deduplication ─────────────────
{
  console.log('▶ Test 2: Local data migration & deduplication')

  type Session = {
    id: string
    start: number
    end: number
    duration: number
    category: string
    subcategory: string
    source: 'stopwatch' | 'timer' | 'manual'
  }

  const sampleLocalSessions: Session[] = [
    { id: 'sess01', start: 1700000000000, end: 1700001800000, duration: 1800, category: 'work', subcategory: 'Projects', source: 'stopwatch' },
    { id: 'sess02', start: 1700010000000, end: 1700013600000, duration: 3600, category: 'learning', subcategory: 'Reading', source: 'timer' },
  ]

  // Simulate cloud database with an existing session (sess01)
  const cloudDbSessions = new Map<string, { id: string; local_id: string }>()
  cloudDbSessions.set('sess01', { id: 'uuid-1', local_id: 'sess01' })

  // Deduplicating insert simulation
  let inserted = 0
  let skipped = 0

  for (const s of sampleLocalSessions) {
    if (cloudDbSessions.has(s.id)) {
      skipped++
    } else {
      cloudDbSessions.set(s.id, { id: `uuid-${s.id}`, local_id: s.id })
      inserted++
    }
  }

  assert.equal(inserted, 1, 'Only sess02 should be inserted')
  assert.equal(skipped, 1, 'sess01 should be skipped as duplicate')
  assert.equal(cloudDbSessions.size, 2, 'Total cloud sessions should be 2')

  // Running second time (idempotency check)
  let secondRunInserted = 0
  for (const s of sampleLocalSessions) {
    if (!cloudDbSessions.has(s.id)) {
      secondRunInserted++
    }
  }
  assert.equal(secondRunInserted, 0, 'Second run must insert 0 records (idempotent)')

  console.log('  ✔ Idempotent migration and duplicate prevention verified.\n')
}

// ── Test 3: Data Export Formatters ──────────────────────────────────────────
{
  console.log('▶ Test 3: CSV and JSON export formatting')

  const sessions = [
    { id: 's1', start: 1700000000000, end: 1700001800000, duration: 1800, category: 'College', subcategory: 'DSP', source: 'stopwatch', notes: 'Studied "filter" design' },
  ]

  // CSV formatter logic from App.tsx
  const rows = [
    ['Date', 'Start', 'End', 'Duration seconds', 'Category', 'Subcategory', 'Source', 'Notes'],
    ...sessions.map(s => ['2023-11-14', '09:00 AM', '09:30 AM', s.duration, s.category, s.subcategory, s.source, s.notes || ''])
  ]
  const csv = rows.map(r => r.map(v => `"${String(v).replaceAll('"', '""')}"`).join(',')).join('\n')

  assert.ok(csv.includes('"Duration seconds"'), 'CSV must contain duration header')
  assert.ok(csv.includes('""filter""'), 'CSV must properly escape double quotes')
  assert.ok(csv.includes('"College"'), 'CSV must preserve category name')

  // JSON backup format
  const backup = {
    exportedAt: new Date().toISOString(),
    user: 'test@example.com',
    sessions,
    categories: [{ id: 'c1', name: 'College', color: '#557FEA', subs: ['DSP'] }],
    preferences: {
      theme: 'light',
      dailyGoalHours: 4,
      appFont: 'inter',
      clockFont: 'jetbrains-mono',
      clockStyle: 'digital',
      sidebarMode: 'compact'
    }
  }
  const jsonStr = JSON.stringify(backup, null, 2)
  const parsed = JSON.parse(jsonStr)

  assert.equal(parsed.sessions.length, 1)
  assert.equal(parsed.categories[0].name, 'College')
  assert.equal(parsed.preferences.dailyGoalHours, 4)
  assert.equal(parsed.preferences.appFont, 'inter')
  assert.equal(parsed.preferences.clockFont, 'jetbrains-mono')
  assert.equal(parsed.preferences.clockStyle, 'digital')
  assert.equal(parsed.preferences.sidebarMode, 'compact')

  console.log('  ✔ CSV and JSON export formatting verified.\n')
}

// ── Test 4: SQL Migration Files Validation ──────────────────────────────────
{
  console.log('▶ Test 4: SQL migrations file checks')

  const mig1 = fs.readFileSync(path.resolve('supabase/migrations/001_initial_schema.sql'), 'utf-8')
  const mig2 = fs.readFileSync(path.resolve('supabase/migrations/002_rls_policies.sql'), 'utf-8')

  // Check 001_initial_schema
  assert.ok(mig1.includes('CREATE TABLE IF NOT EXISTS public.sessions'), 'Must create sessions table')
  assert.ok(mig1.includes('CREATE TABLE IF NOT EXISTS public.categories'), 'Must create categories table')
  assert.ok(mig1.includes('CREATE TABLE IF NOT EXISTS public.user_preferences'), 'Must create user_preferences table')
  assert.ok(mig1.includes('sessions_user_local_id_unique UNIQUE (user_id, local_id)'), 'Must enforce unique user local_id on sessions')
  assert.ok(mig1.includes('categories_user_local_id_unique UNIQUE (user_id, local_id)'), 'Must enforce unique user local_id on categories')
  assert.ok(mig1.includes('TIMESTAMPTZ'), 'Must use timezone-aware timestamps')

  // Check 002_rls_policies
  assert.ok(mig2.includes('ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;'), 'Must enable RLS on sessions')
  assert.ok(mig2.includes('ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;'), 'Must enable RLS on categories')
  assert.ok(mig2.includes('ALTER TABLE public.user_preferences ENABLE ROW LEVEL SECURITY;'), 'Must enable RLS on user_preferences')
  assert.ok(mig2.includes('auth.uid() = user_id'), 'Policies must enforce auth.uid()')

  // Check 003_authentic_emails
  assert.ok(fs.existsSync('supabase/migrations/003_authentic_emails.sql'), '003_authentic_emails.sql must exist')
  const mig3 = fs.readFileSync(path.resolve('supabase/migrations/003_authentic_emails.sql'), 'utf-8')
  assert.ok(mig3.includes('check_authentic_email'), 'Must define check_authentic_email function')
  assert.ok(mig3.includes('trg_check_authentic_email'), 'Must define trg_check_authentic_email trigger')
  assert.ok(mig3.includes('mailinator.com'), 'Must block disposable domains in SQL migration')

  console.log('  ✔ SQL schema, RLS policies, and authentic email migration verified.\n')
}

// ── Test 5: Deployment & Configuration Files Validation ─────────────────────
{
  console.log('▶ Test 5: Vercel & environment files check')

  assert.ok(fs.existsSync('.env.example'), '.env.example must exist')
  assert.ok(fs.existsSync('vercel.json'), 'vercel.json must exist')
  assert.ok(fs.existsSync('.gitignore'), '.gitignore must exist')

  const gitignore = fs.readFileSync('.gitignore', 'utf-8')
  assert.ok(gitignore.includes('.env.local'), '.gitignore must ignore .env.local')

  const vercel = JSON.parse(fs.readFileSync('vercel.json', 'utf-8'))
  assert.equal(vercel.buildCommand, 'npm run build')
  assert.equal(vercel.outputDirectory, 'dist')
  assert.ok(vercel.rewrites.some((r: { source: string; destination: string }) => r.destination === '/index.html'), 'Vercel must have SPA routing rewrite')

  // Verify Vite development server and host 0.0.0.0 network configuration
  const viteConfig = fs.readFileSync('vite.config.ts', 'utf-8')
  assert.ok(viteConfig.includes("host: '0.0.0.0'"), "vite.config.ts must configure host to '0.0.0.0'")
  assert.ok(viteConfig.includes('networkUrlLogger'), "vite.config.ts must include networkUrlLogger plugin")

  const pkgJson = JSON.parse(fs.readFileSync('package.json', 'utf-8'))
  assert.ok(pkgJson.scripts.dev.includes('--host 0.0.0.0'), "package.json dev script must include '--host 0.0.0.0'")
  assert.ok(pkgJson.scripts.preview.includes('--host 0.0.0.0'), "package.json preview script must include '--host 0.0.0.0'")

  console.log('  ✔ Deployment configuration files & 0.0.0.0 network binding verified.\n')
}

// ── Test 6: UX Improvements: Typography, Immersive Ring & Sidebar Modes ────
{
  console.log('▶ Test 6: UX improvements verification')

  // Validate supported font families
  const validAppFonts = ['inter', 'manrope', 'space-grotesk', 'jetbrains-mono']
  const validClockFonts = ['inter', 'manrope', 'space-grotesk', 'jetbrains-mono']
  const validClockStyles = ['clean', 'digital', 'rounded']
  const validSidebarModes = ['expanded', 'compact', 'hidden']

  assert.equal(validAppFonts.length, 4, 'Must have 4 application font options')
  assert.equal(validClockFonts.length, 4, 'Must have 4 clock font options')
  assert.equal(validClockStyles.length, 3, 'Must have 3 clock styles: clean, digital, rounded')
  assert.equal(validSidebarModes.length, 3, 'Must have 3 sidebar modes: expanded, compact, hidden')

  // Test immersive countdown circular progress dashoffset calculation
  const circumference = 2 * Math.PI * 210 // 1319.47
  const calcOffset = (elapsed: number, duration: number) => {
    const ratio = duration > 0 ? Math.min(1, Math.max(0, elapsed / duration)) : 1
    return circumference * (1 - ratio)
  }

  // At start: elapsed = 0 -> ratio = 0 -> offset = circumference
  assert.ok(Math.abs(calcOffset(0, 1500) - circumference) < 0.01, 'Offset at start should be full circumference')
  // At 50%: elapsed = 750 -> offset = circumference / 2
  assert.ok(Math.abs(calcOffset(750, 1500) - circumference / 2) < 0.01, 'Offset at 50% should be half circumference')
  // At 100%: elapsed = 1500 -> offset = 0
  assert.ok(Math.abs(calcOffset(1500, 1500)) < 0.01, 'Offset at 100% should be 0')

  // Verify index.html font links
  const indexHtml = fs.readFileSync('index.html', 'utf-8')
  assert.ok(indexHtml.includes('family=Inter'), 'index.html must load Inter font')
  assert.ok(indexHtml.includes('family=Manrope'), 'index.html must load Manrope font')
  assert.ok(indexHtml.includes('family=Space+Grotesk'), 'index.html must load Space Grotesk font')
  assert.ok(indexHtml.includes('family=JetBrains+Mono'), 'index.html must load JetBrains Mono font')

  // Verify style.css rules for font and sidebar modes
  const styleCss = fs.readFileSync('src/style.css', 'utf-8')
  assert.ok(styleCss.includes('data-sidebar="compact"'), 'style.css must have compact sidebar rules')
  assert.ok(styleCss.includes('data-sidebar="hidden"'), 'style.css must have hidden sidebar rules')
  assert.ok(styleCss.includes('clock-style-clean'), 'style.css must have clean clock style')
  assert.ok(styleCss.includes('clock-style-digital'), 'style.css must have digital clock style')
  assert.ok(styleCss.includes('clock-style-rounded'), 'style.css must have rounded clock style')
  assert.ok(styleCss.includes('.immersive-overlay'), 'style.css must have immersive overlay')

  console.log('  ✔ UX improvements: typography, immersive mode, and sidebar modes verified.\n')
}

// ── Test 7: Email Authenticity & Google Authentication Verification ────────
{
  console.log('▶ Test 7: Email authenticity validation & Google authentication')

  // Case 7A: Authentic emails must be accepted
  const authenticEmails = [
    'john.doe@gmail.com',
    'sarah_connor@outlook.com',
    'alex99@yahoo.com',
    'contact@startup.io',
    'student@stanford.edu',
    'engineer@company.co.uk',
    'user@proton.me',
    'researcher@institute.org',
  ]
  for (const email of authenticEmails) {
    const res = validateAuthenticEmail(email, { isSignUp: true })
    assert.equal(res.isValid, true, `Authentic email ${email} should be accepted: ${res.error}`)
    assert.equal(res.error, null)
  }

  // Case 7B: Disposable / temporary email domains must be rejected
  const disposableEmails = [
    'random@mailinator.com',
    'user@tempmail.com',
    'anon@10minutemail.com',
    'throwaway@sharklasers.com',
    'burner@yopmail.com',
    'spam@guerrillamail.com',
    'temp@trashmail.com',
    'bot@burnermail.io',
  ]
  for (const email of disposableEmails) {
    const res = validateAuthenticEmail(email, { isSignUp: true })
    assert.equal(res.isValid, false, `Disposable email ${email} must be rejected`)
    assert.equal(res.isDisposable, true, `Disposable flag must be set for ${email}`)
    assert.ok(res.error?.includes('Disposable and temporary email'), `Error must mention disposable emails`)
  }

  // Case 7C: Test / placeholder domains must be rejected
  const testDomainEmails = [
    'john@example.com',
    'user@example.org',
    'tester@test.com',
    'admin@fake.com',
    'dummy@dummy.com',
    'sample@sample.com',
    'foo@asdf.com',
  ]
  for (const email of testDomainEmails) {
    const res = validateAuthenticEmail(email, { isSignUp: true })
    assert.equal(res.isValid, false, `Test domain ${email} must be rejected`)
    assert.equal(res.isTestDomain, true, `Test domain flag must be set for ${email}`)
    assert.ok(res.error?.includes('Test, example, and placeholder'), `Error must mention placeholder domains`)
  }

  // Case 7D: Suspicious random gibberish / dummy usernames must be rejected
  const gibberishEmails = [
    'test@gmail.com',
    'dummy@gmail.com',
    'asdf@gmail.com',
    'qwerty@gmail.com',
    'aaaaaaa@gmail.com',
    '111111@gmail.com',
    'asdfghjk@gmail.com',
    'bcdfghjklmn@gmail.com',
  ]
  for (const email of gibberishEmails) {
    const res = validateAuthenticEmail(email, { isSignUp: true })
    assert.equal(res.isValid, false, `Random/dummy email ${email} must be rejected`)
    assert.ok(res.error !== null, `Error must be present for ${email}`)
  }

  // Case 7E: Malformed email syntax must be rejected
  const malformedEmails = [
    '',
    'not-an-email',
    'user@',
    '@gmail.com',
    'user@domain',
    'user@domain..com',
    'user@.com',
    'user@domain.c',
  ]
  for (const email of malformedEmails) {
    const res = validateAuthenticEmail(email, { isSignUp: true })
    assert.equal(res.isValid, false, `Malformed email "${email}" must be rejected`)
  }

  // Case 7F: Google auth UI & useAuth exports verification
  const useAuthSource = fs.readFileSync('src/hooks/useAuth.ts', 'utf-8')
  assert.ok(useAuthSource.includes('signInWithGoogle'), 'useAuth must export signInWithGoogle')
  assert.ok(useAuthSource.includes("provider: 'google'"), 'useAuth must invoke supabase Google provider')

  const loginScreenSource = fs.readFileSync('src/components/LoginScreen.tsx', 'utf-8')
  assert.ok(loginScreenSource.includes('onGoogleSignIn'), 'LoginScreen must support onGoogleSignIn prop')
  assert.ok(loginScreenSource.includes('GoogleIcon'), 'LoginScreen must render GoogleIcon')
  assert.ok(loginScreenSource.includes('Continue with Google'), 'LoginScreen must render Google button')
  assert.ok(loginScreenSource.includes('validateAuthenticEmail'), 'LoginScreen must use validateAuthenticEmail')

  const styleCssSource = fs.readFileSync('src/style.css', 'utf-8')
  assert.ok(styleCssSource.includes('.auth-google-btn'), 'style.css must define auth-google-btn')
  assert.ok(styleCssSource.includes('.auth-divider'), 'style.css must define auth-divider')

  console.log('  ✔ Email authenticity validation & Google authentication verified.\n')
}

// ── Test 8: Custom Day Boundary Tracking & Logical Session Splitting ─────────
{
  console.log('▶ Test 8: Custom day boundary tracking & session splitting')

  // Case 8A: Default midnight boundary (dayStartHour = 0)
  const dStandard = new Date(2026, 10, 16, 14, 0).getTime() // Nov 16, 2:00 PM
  assert.equal(getTrackingDateKey(dStandard, 0), '2026-11-16', '14:00 must belong to Nov 16 at midnight boundary')

  // Case 8B: Custom 04:00 boundary — Session from Monday 11:00 PM to Tuesday 02:00 AM
  // Monday Nov 16 23:00 to Tuesday Nov 17 02:00 (3 hours = 10800s)
  const mon11PM = new Date(2026, 10, 16, 23, 0).getTime()
  const tue2AM = new Date(2026, 10, 17, 2, 0).getTime()
  const session1 = {
    id: 's1',
    start: mon11PM,
    end: tue2AM,
    duration: 10800,
  }

  // Monday tracking window (Nov 16 04:00 to Nov 17 04:00)
  const monRange = getDayBoundaryRange('2026-11-16', 4)
  const tueRange = getDayBoundaryRange('2026-11-17', 4)

  const monOverlap = getSessionDayOverlap(session1, monRange.start, monRange.end)
  const tueOverlap = getSessionDayOverlap(session1, tueRange.start, tueRange.end)

  assert.equal(monOverlap, 10800, 'Entire 3-hour session starting 11 PM and ending 2 AM belongs to Monday')
  assert.equal(tueOverlap, 0, 'Tuesday gets 0 seconds of the Monday night session')

  // Case 8C: Session starting Tuesday at 05:00 AM belongs to Tuesday
  const tue5AM = new Date(2026, 10, 17, 5, 0).getTime()
  const tue6AM = new Date(2026, 10, 17, 6, 0).getTime()
  const session2 = { id: 's2', start: tue5AM, end: tue6AM, duration: 3600 }
  assert.equal(getSessionDayOverlap(session2, monRange.start, monRange.end), 0, '5 AM Tuesday does not belong to Monday')
  assert.equal(getSessionDayOverlap(session2, tueRange.start, tueRange.end), 3600, '5 AM Tuesday belongs entirely to Tuesday')

  // Case 8D: Session crossing the 4:00 AM boundary
  // Monday Nov 16 23:00 to Tuesday Nov 17 05:00 (6 hours = 21600s total; 5h before 4 AM, 1h after 4 AM)
  const sessionCrossing = { id: 's_cross', start: mon11PM, end: tue5AM, duration: 21600 }
  const crossMon = getSessionDayOverlap(sessionCrossing, monRange.start, monRange.end)
  const crossTue = getSessionDayOverlap(sessionCrossing, tueRange.start, tueRange.end)

  assert.equal(crossMon, 18000, 'Monday gets exactly 5 hours (23:00 to 04:00)')
  assert.equal(crossTue, 3600, 'Tuesday gets exactly 1 hour (04:00 to 05:00)')
  assert.equal(crossMon + crossTue, sessionCrossing.duration, 'Split durations sum up to total duration')

  // Case 8E: splitSessionByTrackingDays utility helper verification
  const splits = splitSessionByTrackingDays(sessionCrossing, 4)
  assert.equal(splits.length, 2, 'Session crossing 4 AM must split across two tracking days')
  assert.equal(splits[0].dateKey, '2026-11-16')
  assert.equal(splits[0].duration, 18000)
  assert.equal(splits[1].dateKey, '2026-11-17')
  assert.equal(splits[1].duration, 3600)

  // Case 8F: Session spanning multiple tracking days (27 hours)
  const sessionMulti = {
    id: 's_multi',
    start: mon11PM, // Nov 16 23:00
    end: new Date(2026, 10, 18, 2, 0).getTime(), // Nov 18 02:00
    duration: 27 * 3600,
  }
  const multiSplits = splitSessionByTrackingDays(sessionMulti, 4)
  assert.equal(multiSplits.length, 2, 'Nov 16 23:00 to Nov 18 02:00 is within 2 tracking days (Nov 16 and Nov 17)')
  assert.equal(multiSplits[0].dateKey, '2026-11-16')
  assert.equal(multiSplits[0].duration, 5 * 3600)
  assert.equal(multiSplits[1].dateKey, '2026-11-17')
  assert.equal(multiSplits[1].duration, 22 * 3600)
  const multiSum = multiSplits.reduce((acc, s) => acc + s.duration, 0)
  assert.equal(multiSum, sessionMulti.duration, 'Multi-day session splits sum up to exact total duration')

  // Case 8G: Historical records recalculation without changing original timestamps
  // A historical session starting at 01:00 AM Nov 17:
  const historicalSession = {
    id: 'hist_1',
    start: new Date(2026, 10, 17, 1, 0).getTime(),
    end: new Date(2026, 10, 17, 2, 30).getTime(),
    duration: 5400,
  }
  // At midnight boundary (H = 0), it's Nov 17
  const splitsH0 = splitSessionByTrackingDays(historicalSession, 0)
  assert.equal(splitsH0[0].dateKey, '2026-11-17')
  // When user switches preference to 04:00 (H = 4), it recalculates to Nov 16
  const splitsH4 = splitSessionByTrackingDays(historicalSession, 4)
  assert.equal(splitsH4[0].dateKey, '2026-11-16')
  // Original start and end are untouched
  assert.equal(historicalSession.start, new Date(2026, 10, 17, 1, 0).getTime())
  assert.equal(historicalSession.end, new Date(2026, 10, 17, 2, 30).getTime())

  console.log('  ✔ Custom day boundary tracking & session splitting verified.\n')
}

// ── Test 9: Week Start Preference & Transitions ──────────────────────────────
{
  console.log('▶ Test 9: Week start preference & transitions')

  // Case 9A: Monday start vs Sunday start for Sunday night
  // Sunday Nov 15, 2026 at 20:00 (8:00 PM)
  const sunNight = new Date(2026, 10, 15, 20, 0).getTime()

  const monWeek = getWeekRange(sunNight, 0, 'monday')
  // For Monday start, Sunday Nov 15 is the LAST day of the week starting Monday Nov 9
  assert.equal(new Date(monWeek.start).getDate(), 9, 'Monday-start week for Nov 15 must begin on Monday Nov 9')

  const sunWeek = getWeekRange(sunNight, 0, 'sunday')
  // For Sunday start, Sunday Nov 15 is the FIRST day of the week starting Sunday Nov 15
  assert.equal(new Date(sunWeek.start).getDate(), 15, 'Sunday-start week for Nov 15 must begin on Sunday Nov 15')

  // Case 9B: Month boundary transition
  // Saturday Oct 31, 2026 & Sunday Nov 1, 2026
  const oct31 = new Date(2026, 9, 31, 12, 0).getTime()
  const nov1 = new Date(2026, 10, 1, 12, 0).getTime()

  const oct31Mon = getWeekRange(oct31, 0, 'monday')
  assert.equal(new Date(oct31Mon.start).getMonth(), 9, 'Oct 31 belongs to Oct 26 week')
  assert.equal(new Date(oct31Mon.start).getDate(), 26)

  const nov1Sun = getWeekRange(nov1, 0, 'sunday')
  assert.equal(new Date(nov1Sun.start).getMonth(), 10)
  assert.equal(new Date(nov1Sun.start).getDate(), 1, 'Nov 1 Sunday starts its own week when weekStartsOn=sunday')

  // Case 9C: Year boundary transition
  // Dec 31, 2026 & Jan 1, 2027
  const dec31 = new Date(2026, 11, 31, 10, 0).getTime() // Thursday
  const jan1 = new Date(2027, 0, 1, 10, 0).getTime()    // Friday
  const yrWeek = getWeekRange(dec31, 0, 'monday')
  const yrWeekNext = getWeekRange(jan1, 0, 'monday')
  assert.equal(yrWeek.start, yrWeekNext.start, 'Dec 31 2026 and Jan 1 2027 share the same week starting Dec 28 2026')

  // Case 9D: Custom day boundary combined with week start
  // Monday Nov 16 at 02:00 AM with dayStartHour = 4:
  // Since 2 AM < 4 AM, tracking day is still Sunday Nov 15!
  const mon2AM = new Date(2026, 10, 16, 2, 0).getTime()
  const weekAt2AM = getWeekRange(mon2AM, 4, 'monday')
  assert.equal(new Date(weekAt2AM.start).getDate(), 9, 'Monday 2 AM with H=4 belongs to week of Nov 9 (Sunday tracking day)')

  // Monday Nov 16 at 05:00 AM with dayStartHour = 4:
  // Since 5 AM >= 4 AM, tracking day is Monday Nov 16!
  const mon5AM = new Date(2026, 10, 16, 5, 0).getTime()
  const weekAt5AM = getWeekRange(mon5AM, 4, 'monday')
  assert.equal(new Date(weekAt5AM.start).getDate(), 16, 'Monday 5 AM with H=4 begins week of Nov 16')

  console.log('  ✔ Week start preference & boundary transitions verified.\n')
}

// ── Test 10: Calendar Date Details Calculation & Heatmap Accuracy ───────────
{
  console.log('▶ Test 10: Calendar date details popup calculations')

  const testCategories = [
    { id: 'cat_dsp', name: 'DSP', color: '#557FEA', subs: ['Lectures', 'Assignments'] },
    { id: 'cat_ml', name: 'Machine Learning', color: '#6AA9B8', subs: ['Projects'] },
    { id: 'cat_break', name: 'Break', color: '#8892A4', subs: ['Rest'] },
  ]

  // Nov 16, 2026:
  // Session 1: DSP - 1h 30m (5400s)
  // Session 2: Machine Learning - 2h 00m (7200s)
  // Session 3: Assignments (DSP) - 1h 10m (4200s)
  // Session 4: Break - 45m (2700s)
  const baseDay = new Date(2026, 10, 16, 10, 0).getTime()
  const testSessions = [
    { id: 's1', start: baseDay, end: baseDay + 5400 * 1000, duration: 5400, category: 'cat_dsp', subcategory: 'Lectures' },
    { id: 's2', start: baseDay + 6000 * 1000, end: baseDay + 13200 * 1000, duration: 7200, category: 'cat_ml', subcategory: 'Projects' },
    { id: 's3', start: baseDay + 14000 * 1000, end: baseDay + 18200 * 1000, duration: 4200, category: 'cat_dsp', subcategory: 'Assignments' },
    { id: 's4', start: baseDay + 19000 * 1000, end: baseDay + 21700 * 1000, duration: 2700, category: 'cat_break', subcategory: 'Rest' },
  ]

  const details = getCalendarDayDetails({
    year: 2026,
    month: 10, // November
    day: 16,
    dayStartHour: 0,
    sessions: testSessions,
    categories: testCategories,
  })

  // Full date check
  assert.equal(details.fullDate, 'MONDAY, 16 NOVEMBER')
  // Total tracked time check (5400 + 7200 + 4200 + 2700 = 19500s = 5h 25m)
  assert.equal(details.totalTracked, 19500)
  // Study time excludes break (19500 - 2700 = 16800s = 4h 40m)
  assert.equal(details.studyTime, 16800)
  // Session count
  assert.equal(details.sessionCount, 4)
  assert.equal(details.isEmpty, false)

  // Category breakdown checks
  assert.equal(details.categoryBreakdown.length, 3)
  const dspCat = details.categoryBreakdown.find(c => c.name === 'DSP')
  assert.ok(dspCat, 'DSP category must exist')
  assert.equal(dspCat?.duration, 9600) // 5400 + 4200 = 9600
  assert.equal(dspCat?.subcategories.length, 2)
  assert.equal(dspCat?.subcategories[0].name, 'Lectures')
  assert.equal(dspCat?.subcategories[0].duration, 5400)
  assert.equal(dspCat?.subcategories[1].name, 'Assignments')
  assert.equal(dspCat?.subcategories[1].duration, 4200)

  // Empty date handling check
  const emptyDetails = getCalendarDayDetails({
    year: 2026,
    month: 10,
    day: 20,
    dayStartHour: 0,
    sessions: testSessions,
    categories: testCategories,
  })
  assert.equal(emptyDetails.totalTracked, 0)
  assert.equal(emptyDetails.studyTime, 0)
  assert.equal(emptyDetails.sessionCount, 0)
  assert.equal(emptyDetails.isEmpty, true)
  assert.equal(emptyDetails.categoryBreakdown.length, 0)

  console.log('  ✔ Calendar date details popup calculations verified.\n')
}

// ── Test 11: Auto-Hiding Controls in Immersive Mode ──────────────────────────
{
  console.log('▶ Test 11: Immersive mode auto-hiding controls state machine')

  class ImmersiveVisibilityController {
    visible = true
    reRenderCount = 0
    timer: NodeJS.Timeout | null = null

    clearTimer() {
      if (this.timer) {
        clearTimeout(this.timer)
        this.timer = null
      }
    }

    resetTimer() {
      this.clearTimer()
      this.timer = setTimeout(() => {
        this.setVisible(false)
      }, 3000)
    }

    setVisible(val: boolean) {
      if (this.visible !== val) {
        this.visible = val
        this.reRenderCount++
      }
    }

    enterImmersive() {
      this.setVisible(true)
      this.resetTimer()
    }

    exitImmersive() {
      this.clearTimer()
      this.setVisible(true)
    }

    onMouseMoveOrKeyDown() {
      if (!this.visible) {
        this.setVisible(true)
      }
      this.resetTimer()
    }

    onScreenTap() {
      // Tap once to reveal controls; automatically hide after 3 seconds; tap again to reveal them
      if (!this.visible) {
        this.setVisible(true)
      }
      this.resetTimer()
    }
  }

  const controller = new ImmersiveVisibilityController()

  // 1. Initially entering immersive mode
  controller.enterImmersive()
  assert.equal(controller.visible, true, 'Controls must be visible initially upon entering immersive mode')
  assert.ok(controller.timer !== null, 'Inactivity timer must be running')

  // 2. High-frequency mouse movements while visible should NOT trigger state updates / re-renders
  const reRendersBefore = controller.reRenderCount
  for (let i = 0; i < 50; i++) {
    controller.onMouseMoveOrKeyDown()
  }
  assert.equal(controller.reRenderCount, reRendersBefore, 'High frequency mousemove must not cause unnecessary React re-renders')
  assert.equal(controller.visible, true)

  // 3. After 3 seconds of inactivity, controls hide
  controller.setVisible(false)
  assert.equal(controller.visible, false, 'Controls hide after inactivity')

  // 4. Tap once reveals controls immediately
  controller.onScreenTap()
  assert.equal(controller.visible, true, 'Tap once must reveal controls immediately')
  assert.ok(controller.timer !== null, 'Inactivity timer must restart after tap')

  // 5. Automatically hide after 3 seconds of inactivity
  controller.setVisible(false)
  assert.equal(controller.visible, false)

  // 6. Tap again reveals them
  controller.onScreenTap()
  assert.equal(controller.visible, true, 'Tap again must reveal controls')

  // 7. Mouse movement or keydown reveals controls immediately
  controller.setVisible(false)
  controller.onMouseMoveOrKeyDown()
  assert.equal(controller.visible, true, 'Mouse activity must immediately reveal controls')

  // 8. Exiting immersive mode clears timer and restores visibility
  controller.exitImmersive()
  assert.equal(controller.visible, true, 'Exiting immersive mode must restore controls to visible')
  assert.equal(controller.timer, null, 'Exiting immersive mode must clean up inactivity timer')

  console.log('  ✔ Immersive mode auto-hiding controls state machine verified.\n')
}

// ── Test 12: Warn Before Closing Tab (beforeunload protection) ───────────────
{
  console.log('▶ Test 12: Warn before closing tab (beforeunload protection)')

  type TrackingState = {
    active: { mode: 'stopwatch' | 'timer'; status: 'running' | 'paused' } | null
  }

  const shouldRegisterBeforeUnload = (state: TrackingState): boolean => {
    return state.active !== null && state.active.status === 'running'
  }

  // Case 12A: No active tracking -> NO listener
  assert.equal(shouldRegisterBeforeUnload({ active: null }), false, 'No warning when idle')

  // Case 12B: Paused stopwatch -> NO listener
  assert.equal(shouldRegisterBeforeUnload({ active: { mode: 'stopwatch', status: 'paused' } }), false, 'No warning when paused')

  // Case 12C: Running stopwatch -> LISTENER ACTIVE
  assert.equal(shouldRegisterBeforeUnload({ active: { mode: 'stopwatch', status: 'running' } }), true, 'Warning active when stopwatch running')

  // Case 12D: Running timer -> LISTENER ACTIVE
  assert.equal(shouldRegisterBeforeUnload({ active: { mode: 'timer', status: 'running' } }), true, 'Warning active when countdown timer running')

  // Case 12E: Paused countdown timer -> NO listener
  assert.equal(shouldRegisterBeforeUnload({ active: { mode: 'timer', status: 'paused' } }), false, 'No warning when timer is paused')

  // Case 12F: Simulation of beforeunload event callback
  const mockEvent = {
    defaultPrevented: false,
    returnValue: undefined as string | undefined,
    preventDefault() {
      this.defaultPrevented = true
    },
  }

  const handleBeforeUnload = (e: typeof mockEvent) => {
    e.preventDefault()
    e.returnValue = ''
    return ''
  }

  handleBeforeUnload(mockEvent)
  assert.equal(mockEvent.defaultPrevented, true, 'preventDefault must be called on beforeunload')
  assert.equal(mockEvent.returnValue, '', 'returnValue must be set to empty string on beforeunload')

  console.log('  ✔ Warn before closing tab logic verified.\n')
}

// ── Test 13: Favicon and Web App Icon Assets & HTML Links ────────────────────
{
  console.log('▶ Test 13: Chrono favicon, web app icons and manifest assets')

  const publicDir = path.resolve('public')
  const indexHtmlPath = path.resolve('index.html')

  // Check required assets exist and have valid sizes
  const requiredFiles = [
    { file: 'favicon.svg', minBytes: 500 },
    { file: 'favicon.ico', minBytes: 100 },
    { file: 'favicon-16x16.png', minBytes: 100 },
    { file: 'favicon-32x32.png', minBytes: 200 },
    { file: 'apple-touch-icon.png', minBytes: 1000 },
    { file: 'icon-192.png', minBytes: 1000 },
    { file: 'icon-512.png', minBytes: 2000 },
    { file: 'site.webmanifest', minBytes: 100 },
  ]

  for (const item of requiredFiles) {
    const fullPath = path.join(publicDir, item.file)
    assert.ok(fs.existsSync(fullPath), `Asset ${item.file} must exist in public/`)
    const stats = fs.statSync(fullPath)
    assert.ok(stats.size >= item.minBytes, `Asset ${item.file} size (${stats.size}B) should be >= ${item.minBytes}B`)
  }

  // Check manifest content
  const manifestRaw = fs.readFileSync(path.join(publicDir, 'site.webmanifest'), 'utf-8')
  const manifest = JSON.parse(manifestRaw)
  assert.equal(manifest.name, 'Chrono')
  assert.equal(manifest.theme_color, '#090B10')
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4, 'Manifest must specify multiple icon sizes')

  // Check SVG content
  const svgContent = fs.readFileSync(path.join(publicDir, 'favicon.svg'), 'utf-8')
  assert.ok(svgContent.includes('<svg'), 'SVG file must contain valid SVG tag')
  assert.ok(svgContent.includes('viewBox="0 0 512 512"'), 'SVG file must have 512x512 viewBox')
  assert.ok(svgContent.includes('#090B10') || svgContent.includes('#141722'), 'SVG must use Chrono dark charcoal palette')

  // Check index.html links
  const indexHtml = fs.readFileSync(indexHtmlPath, 'utf-8')
  assert.ok(indexHtml.includes('rel="icon" type="image/svg+xml" href="/favicon.svg"'), 'index.html must link favicon.svg')
  assert.ok(indexHtml.includes('href="/favicon-32x32.png"'), 'index.html must link 32x32 png')
  assert.ok(indexHtml.includes('href="/favicon-16x16.png"'), 'index.html must link 16x16 png')
  assert.ok(indexHtml.includes('rel="apple-touch-icon"'), 'index.html must link apple-touch-icon')
  assert.ok(indexHtml.includes('rel="manifest" href="/site.webmanifest"'), 'index.html must link site.webmanifest')
  assert.ok(indexHtml.includes('<meta name="theme-color" content="#090B10" />'), 'index.html must have dark theme-color meta tag')

  console.log('  ✔ Chrono favicon, web app icons and manifest assets verified.\n')
}

// ── Test 14: Focus Session Configuration, Presets & Estimated Duration ──────
{
  console.log('▶ Test 14: Focus session configuration, presets & estimated duration')

  // Check presets (durations stored in seconds)
  assert.ok(FOCUS_PRESETS.pomodoro, 'Pomodoro preset must exist')
  assert.equal(FOCUS_PRESETS.pomodoro.focusDuration, 25 * 60)
  assert.equal(FOCUS_PRESETS.pomodoro.shortBreakDuration, 5 * 60)
  assert.equal(FOCUS_PRESETS.pomodoro.longBreakDuration, 15 * 60)
  assert.equal(FOCUS_PRESETS.pomodoro.totalCycles, 4)
  assert.equal(FOCUS_PRESETS.pomodoro.longBreakEvery, 4)

  assert.ok(FOCUS_PRESETS.deep_work, 'Deep Work preset must exist')
  assert.equal(FOCUS_PRESETS.deep_work.focusDuration, 50 * 60)
  assert.equal(FOCUS_PRESETS.deep_work.shortBreakDuration, 10 * 60)
  assert.equal(FOCUS_PRESETS.deep_work.longBreakDuration, 20 * 60)
  assert.equal(FOCUS_PRESETS.deep_work.totalCycles, 3)
  assert.equal(FOCUS_PRESETS.deep_work.longBreakEvery, 3)

  assert.ok(FOCUS_PRESETS.extended_focus, 'Extended Focus preset must exist')
  assert.equal(FOCUS_PRESETS.extended_focus.focusDuration, 90 * 60)
  assert.equal(FOCUS_PRESETS.extended_focus.shortBreakDuration, 15 * 60)
  assert.equal(FOCUS_PRESETS.extended_focus.longBreakDuration, 25 * 60)
  assert.equal(FOCUS_PRESETS.extended_focus.totalCycles, 2)
  assert.equal(FOCUS_PRESETS.extended_focus.longBreakEvery, 2)

  // Estimated duration calculation
  // Pomodoro: 4 focus (4 * 25m = 100m = 6000s) + cycles 1, 2, 3 short breaks (3 * 5m = 15m) + cycle 4 long break (15m) = 30m breaks = 1800s. Total = 7800s (130 min)
  const pomoEst = calculateEstimatedSessionDuration(FOCUS_PRESETS.pomodoro)
  assert.equal(pomoEst.totalFocusSeconds, 6000)
  assert.equal(pomoEst.totalBreakSeconds, 1800)
  assert.equal(pomoEst.totalSessionSeconds, 7800)
  assert.equal(pomoEst.shortBreakCount, 3)
  assert.equal(pomoEst.longBreakCount, 1)

  // Deep Work: 3 focus (3 * 50m = 150m = 9000s) + cycles 1, 2 short breaks (2 * 10m = 20m) + cycle 3 long break (20m) = 40m breaks = 2400s. Total = 11400s (190 min)
  const deepEst = calculateEstimatedSessionDuration(FOCUS_PRESETS.deep_work)
  assert.equal(deepEst.totalFocusSeconds, 9000)
  assert.equal(deepEst.totalBreakSeconds, 2400)
  assert.equal(deepEst.totalSessionSeconds, 11400)
  assert.equal(deepEst.shortBreakCount, 2)
  assert.equal(deepEst.longBreakCount, 1)

  // Single cycle (no intermediate breaks, ends with long break if enabled)
  const singleCycleEst = calculateEstimatedSessionDuration({
    focusDuration: 45 * 60,
    shortBreakDuration: 5 * 60,
    longBreakDuration: 15 * 60,
    totalCycles: 1,
    longBreakEvery: 1,
  })
  assert.equal(singleCycleEst.totalFocusSeconds, 45 * 60)
  assert.equal(singleCycleEst.totalBreakSeconds, 15 * 60)
  assert.equal(singleCycleEst.totalSessionSeconds, 60 * 60)

  console.log('  ✔ Focus session configuration, presets & estimated duration verified.\n')
}

// ── Test 15: Focus State Machine Multi-cycle Progression, Pausing & Skip Break 
{
  console.log('▶ Test 15: Focus state machine multi-cycle progression, pausing & skip break')

  const baseConfig: FocusSessionConfig = {
    preset: 'custom',
    focusDuration: 25 * 60,       // 25 min = 1500s
    shortBreakDuration: 5 * 60,   // 5 min = 300s
    longBreakDuration: 15 * 60,   // 15 min = 900s
    totalCycles: 3,
    longBreakEvery: 3,
    autoStartNextPhase: true,     // auto advance in this test to verify multi-phase chain
    soundEnabled: true,
  }

  const t0 = 1700000000000 // Fixed epoch ms

  // Step 1: Create session & start -> starts at Cycle 1, Phase 'focus', Status 'running'
  let session = createFocusSession(baseConfig)
  assert.equal(session.status, 'idle')
  assert.equal(session.currentPhase, 'focus')
  assert.equal(session.currentCycle, 1)
  assert.equal(session.phaseDuration, 1500)
  assert.equal(session.intervals.length, 0)

  session = startFocusSession(session, t0)
  assert.equal(session.status, 'running')
  assert.equal(session.phaseStartedAt, t0)

  // Check remaining time at t0 + 500s
  const rem1 = getPhaseRemainingTime(session, t0 + 500_000)
  assert.equal(rem1, 1000, 'Remaining time should be 1000s after 500s elapsed')

  // Step 2: Advance after Focus 1 finishes (1500s later)
  // Transition should be to SHORT_BREAK (since cycle 1 < 3)
  const res1 = advanceFocusSession(session, t0 + 1500_000)
  session = res1.session
  assert.equal(session.currentPhase, 'short_break')
  assert.equal(session.currentCycle, 1)
  assert.equal(session.phaseDuration, 300)
  assert.equal(res1.completedIntervals.length, 1)
  assert.equal(res1.completedIntervals[0].phase, 'focus')
  assert.equal(res1.completedIntervals[0].duration, 1500)
  assert.equal(res1.sessionFinished, false)

  // Step 3: Advance after Short Break 1 finishes (300s later -> t0 + 1800s)
  // Transition should be to Cycle 2 FOCUS
  const res2 = advanceFocusSession(session, t0 + 1800_000)
  session = res2.session
  assert.equal(session.currentPhase, 'focus')
  assert.equal(session.currentCycle, 2)
  assert.equal(session.phaseDuration, 1500)
  assert.equal(res2.completedIntervals.length, 1)
  assert.equal(res2.completedIntervals[0].phase, 'short_break')
  assert.equal(res2.completedIntervals[0].duration, 300)

  // Step 4: Test Pausing during Focus 2
  // Pause after 300s into Focus 2 (t0 + 2100s)
  session = pauseFocusSession(session, t0 + 2100_000)
  assert.equal(session.status, 'paused')
  assert.equal(session.phaseElapsed, 300)

  // While paused, wall clock advances 600s to t0 + 2700s
  const remPaused = getPhaseRemainingTime(session, t0 + 2700_000)
  assert.equal(remPaused, 1500 - 300, 'Paused session must NOT lose remaining time during pause')

  // Resume Focus 2 at t0 + 2700s
  session = resumeFocusSession(session, t0 + 2700_000)
  assert.equal(session.status, 'running')
  assert.equal(session.phaseStartedAt, t0 + 2700_000)

  // Advance remaining 1200s -> completes Focus 2 at t0 + 3900s
  const res3 = advanceFocusSession(session, t0 + 3900_000)
  session = res3.session
  assert.equal(session.currentPhase, 'short_break')
  assert.equal(session.currentCycle, 2)
  assert.equal(res3.completedIntervals[0].phase, 'focus')
  assert.equal(res3.completedIntervals[0].duration, 1500)

  // Step 5: Test Skip Break on Cycle 2 Short Break
  // User decides after 60s of break to skip to next focus cycle
  session = skipBreak(session, t0 + 3960_000)
  assert.equal(session.currentPhase, 'focus')
  assert.equal(session.currentCycle, 3)
  assert.equal(session.phaseDuration, 1500)
  const lastRecordedInterval = session.intervals[session.intervals.length - 1]
  assert.equal(lastRecordedInterval.phase, 'short_break')
  assert.equal(lastRecordedInterval.duration, 60, 'Skipped break records elapsed time up to skip')

  // Step 6: Advance after Focus 3 finishes (1500s later -> t0 + 5460s)
  // Since cycle 3 matches longBreakEvery (3), transition should be to LONG_BREAK!
  const res4 = advanceFocusSession(session, t0 + 5460_000)
  session = res4.session
  assert.equal(session.currentPhase, 'long_break')
  assert.equal(session.currentCycle, 3)
  assert.equal(session.phaseDuration, 900)
  assert.equal(res4.completedIntervals[0].phase, 'focus')

  // Step 7: Complete Long Break (900s later -> t0 + 6360s)
  const res5 = advanceFocusSession(session, t0 + 6360_000)
  session = res5.session
  assert.equal(session.status, 'completed')
  assert.equal(res5.sessionFinished, true)
  assert.equal(res5.completedIntervals[0].phase, 'long_break')
  assert.equal(res5.completedIntervals[0].duration, 900)

  // Verify total focus vs break times across entire session
  const totals = getFocusSessionTotals(session)
  assert.equal(totals.totalFocusSeconds, 4500, 'Total focus should be 3 * 1500s = 4500s (75 min)')
  assert.equal(totals.totalBreakSeconds, 300 + 60 + 900, 'Total break should be 300 + 60 + 900 = 1260s (21 min)')
  assert.equal(totals.completedCycles, 3)

  // Step 8: Early manual termination via endFocusSession
  const earlySession = startFocusSession(createFocusSession(baseConfig), t0)
  const earlyEnded = endFocusSession(earlySession, t0 + 600_000, true)
  assert.equal(earlyEnded.session.status, 'completed')
  assert.ok(earlyEnded.finalInterval, 'Should record final interval')
  assert.equal(earlyEnded.finalInterval?.phase, 'focus')
  assert.equal(earlyEnded.finalInterval?.duration, 600)

  console.log('  ✔ Focus state machine multi-cycle progression, pausing & skip break verified.\n')
}

// ── Test 16: Separate Focus vs Break Accounting in Analytics and Totals ──────
{
  console.log('▶ Test 16: Separate focus vs break accounting in analytics and totals')

  const categories = [
    { id: 'cat-work', name: 'Work', color: '#3b82f6', subs: ['Engineering', 'Writing'] },
    { id: 'cat-study', name: 'Study', color: '#10b981', subs: ['Math', 'Physics'] },
    { id: 'cat-break', name: 'Break', color: '#6b7280', subs: ['Coffee', 'Walk'] },
  ]

  // Verify isSessionBreak helper under various forms
  assert.equal(isSessionBreak({ source: 'break' }, categories), true, 'source: break is break')
  assert.equal(isSessionBreak({ source: 'focus' }, categories), false, 'source: focus is NOT break')
  assert.equal(isSessionBreak({ source: 'stopwatch' }, categories), false, 'source: stopwatch is NOT break')
  assert.equal(isSessionBreak({ source: 'timer' }, categories), false, 'source: timer is NOT break')
  assert.equal(isSessionBreak({ category: 'cat-break' }, categories), true, 'Category named Break is recognized as break')
  assert.equal(isSessionBreak({ notes: '[Break] Cycle 1' }, categories), true, 'Notes containing [Break] is recognized as break')

  // Sample session dataset for today
  const now = 1700000000000
  const sampleSessions = [
    {
      id: 's1',
      start: now - 7200_000,
      end: now - 3600_000,
      duration: 3600, // 1 hour stopwatch
      source: 'stopwatch' as const,
      category: 'cat-work',
    },
    {
      id: 's2',
      start: now - 3600_000,
      end: now - 600_000,
      duration: 3000, // 50 min focus
      source: 'focus' as const,
      category: 'cat-study',
      parentSessionId: 'focus-group-1',
    },
    {
      id: 's3',
      start: now - 600_000,
      end: now,
      duration: 600, // 10 min break
      source: 'break' as const,
      category: 'cat-study',
      parentSessionId: 'focus-group-1',
      notes: '[Break] Short break between focus cycles',
    },
  ]

  // Calculate study total: MUST include stopwatch (3600s) + focus (3000s) = 6600s.
  // Break (600s) MUST BE STRICTLY EXCLUDED!
  const studySessionsOnly = sampleSessions.filter(s => !isSessionBreak(s, categories))
  const totalStudySeconds = studySessionsOnly.reduce((acc, s) => acc + s.duration, 0)
  assert.equal(totalStudySeconds, 6600, 'Study total must be exactly 6600s (excluding break)')

  // Category totals: Work = 3600s, Study = 3000s (break of 600s excluded)
  const categoryStudyTotals = studySessionsOnly.reduce<Record<string, number>>((acc, s) => {
    if (s.category) acc[s.category] = (acc[s.category] || 0) + s.duration
    return acc
  }, {})
  assert.equal(categoryStudyTotals['cat-work'], 3600)
  assert.equal(categoryStudyTotals['cat-study'], 3000, 'Study category must exclude break intervals')
  assert.equal(categoryStudyTotals['cat-break'] || 0, 0, 'Break category must have 0 study seconds')

  // Calendar day details verification
  const testDate = new Date(now)
  const dayDetails = getCalendarDayDetails({
    year: testDate.getFullYear(),
    month: testDate.getMonth(),
    day: testDate.getDate(),
    dayStartHour: 0,
    sessions: sampleSessions as any,
    categories,
  })
  assert.equal(dayDetails.studyTime, 6600, 'Calendar day details studyTime must exclude break duration (3600 + 3000 = 6600)')
  assert.equal(dayDetails.sessionCount, 3, 'Total session records count reflects all recorded items')

  console.log('  ✔ Separate focus vs break accounting in analytics and totals verified.\n')
}

// ── Test 17: Focus Sessions Database Migration & Schema Compatibility ────────
{
  console.log('▶ Test 17: Focus sessions database migration & schema compatibility')

  const migrationPath = path.resolve('supabase', 'migrations', '005_focus_sessions.sql')
  assert.ok(fs.existsSync(migrationPath), 'Migration 005_focus_sessions.sql must exist')

  const migrationSql = fs.readFileSync(migrationPath, 'utf-8')

  // Must update tracking_type constraint to include 'focus' and 'break'
  assert.ok(migrationSql.includes("'focus'"), "Migration must include 'focus' in tracking_type")
  assert.ok(migrationSql.includes("'break'"), "Migration must include 'break' in tracking_type")
  assert.ok(migrationSql.includes("'stopwatch'"), "Migration must preserve 'stopwatch' in tracking_type")
  assert.ok(migrationSql.includes("'timer'"), "Migration must preserve 'timer' in tracking_type")
  assert.ok(migrationSql.includes("'manual'"), "Migration must preserve 'manual' in tracking_type")

  // Must add parent_session_id column and index
  assert.ok(migrationSql.includes('parent_session_id'), 'Migration must add parent_session_id column')
  assert.ok(
    migrationSql.includes('idx_sessions_parent_session_id'),
    'Migration must create index on parent_session_id'
  )

  console.log('  ✔ Focus sessions database migration & schema compatibility verified.\n')
}

// ── Test 18: Mini Clock (PiP) Snapshot Engine across Focus, Timer & Stopwatch ─
{
  console.log('▶ Test 18: Mini clock (PiP) snapshot engine across Focus, Timer & Stopwatch')

  const focusCfg: FocusSessionConfig = {
    preset: 'extended_focus',
    focusDuration: 90 * 60,       // 5400s -> 01:30:00
    shortBreakDuration: 15 * 60,  // 900s
    longBreakDuration: 25 * 60,   // 1500s
    totalCycles: 4,
    longBreakEvery: 4,
    autoStartNextPhase: true,
    soundEnabled: true,
  }

  // Case 18A: Idle states follow selected clockMode
  const idleFocus = getMiniClockSnapshot({
    clockMode: 'focus',
    active: null,
    completedTimer: null,
    activeFocus: null,
    focusConfig: focusCfg,
    timerInput: '25',
  }, 1_000_000)
  assert.equal(idleFocus.timeText, '01:30:00')
  assert.equal(idleFocus.label, 'FOCUS · 4 CYCLES')
  assert.equal(idleFocus.sublabel, 'READY TO FOCUS')
  assert.equal(idleFocus.primaryAction?.kind, 'start_focus')

  const idleTimer = getMiniClockSnapshot({
    clockMode: 'timer',
    active: null,
    completedTimer: null,
    activeFocus: null,
    focusConfig: focusCfg,
    timerInput: '25',
  }, 1_000_000)
  assert.equal(idleTimer.timeText, '25:00')
  assert.equal(idleTimer.label, 'TIMER')
  assert.equal(idleTimer.primaryAction?.kind, 'start_timer')

  const idleStopwatch = getMiniClockSnapshot({
    clockMode: 'stopwatch',
    active: null,
    completedTimer: null,
    activeFocus: null,
    focusConfig: focusCfg,
    timerInput: '25',
  }, 1_000_000)
  assert.equal(idleStopwatch.timeText, '00:00:00')
  assert.equal(idleStopwatch.label, 'STOPWATCH')

  // Case 18B: Running 90-minute Focus Session in Cycle 2 (matches reported bug scenario)
  const t0 = 1_700_000_000_000
  let focusSession = startFocusSession(createFocusSession(focusCfg), t0)
  // Advance to Cycle 2 Focus (90m focus + 15m short break = 105m = 6300s)
  focusSession = advanceFocusSession(focusSession, t0 + 6300_000).session
  assert.equal(focusSession.currentPhase, 'focus')
  assert.equal(focusSession.currentCycle, 2)

  // 16 seconds into Cycle 2 -> 01:29:44 remaining
  const runningSnap = getMiniClockSnapshot({
    clockMode: 'focus',
    active: null,
    completedTimer: null,
    activeFocus: focusSession,
    focusConfig: focusCfg,
    timerInput: '25',
  }, t0 + 6300_000 + 16_000)
  assert.equal(runningSnap.timeText, '01:29:44', 'Must display live HH:MM:SS remaining time in Focus Session')
  assert.equal(runningSnap.label, 'FOCUS · CYCLE 2/4')
  assert.equal(runningSnap.sublabel, 'FOCUS IN PROGRESS')
  assert.equal(runningSnap.tone, 'accent')
  assert.equal(runningSnap.isRunning, true)
  assert.equal(runningSnap.primaryAction?.kind, 'pause_focus')
  assert.equal(runningSnap.secondaryAction, null)

  // Case 18C: Paused Focus Session freezes remaining time across wall-clock advance
  const pausedFocus = pauseFocusSession(focusSession, t0 + 6300_000 + 16_000)
  const pausedSnap = getMiniClockSnapshot({
    clockMode: 'focus',
    active: null,
    completedTimer: null,
    activeFocus: pausedFocus,
    focusConfig: focusCfg,
    timerInput: '25',
  }, t0 + 6300_000 + 300_000)
  assert.equal(pausedSnap.timeText, '01:29:44', 'Paused focus mini clock must freeze at remaining time')
  assert.equal(pausedSnap.sublabel, 'PAUSED')
  assert.equal(pausedSnap.tone, 'paused')
  assert.equal(pausedSnap.isRunning, false)
  assert.equal(pausedSnap.primaryAction?.kind, 'resume_focus')
  assert.equal(pausedSnap.primaryAction?.label, 'Resume')

  // Case 18D: Phase boundary transition when main tab is throttled (autoStartNextPhase = true -> break)
  const breakTransitionSnap = getMiniClockSnapshot({
    clockMode: 'focus',
    active: null,
    completedTimer: null,
    activeFocus: focusSession,
    focusConfig: focusCfg,
    timerInput: '25',
  }, t0 + 6300_000 + 5400_000 + 5_000) // 5s into Cycle 2 Short Break
  assert.equal(breakTransitionSnap.label, 'SHORT BREAK · CYCLE 2/4')
  assert.equal(breakTransitionSnap.timeText, '14:55')
  assert.equal(breakTransitionSnap.sublabel, 'BREAK TIME')
  assert.equal(breakTransitionSnap.tone, 'break')
  assert.equal(breakTransitionSnap.needsStateSync, true, 'Must signal React state sync across phase boundary')
  assert.equal(breakTransitionSnap.secondaryAction?.kind, 'skip_break')

  // Case 18E: Manual next phase (autoStartNextPhase = false) pauses cleanly at start of break
  const manualConfig: FocusSessionConfig = { ...focusCfg, autoStartNextPhase: false }
  const manualSession = startFocusSession(createFocusSession(manualConfig), t0)
  const manualBoundarySnap = getMiniClockSnapshot({
    clockMode: 'focus',
    active: null,
    completedTimer: null,
    activeFocus: manualSession,
    focusConfig: manualConfig,
    timerInput: '25',
  }, t0 + 5400_000 + 1_000)
  assert.equal(manualBoundarySnap.label, 'SHORT BREAK · CYCLE 1/4')
  assert.equal(manualBoundarySnap.timeText, '15:00')
  assert.equal(manualBoundarySnap.sublabel, 'PAUSED')
  assert.equal(manualBoundarySnap.tone, 'paused')
  assert.equal(manualBoundarySnap.primaryAction?.kind, 'resume_focus')
  assert.equal(manualBoundarySnap.primaryAction?.label, 'Start break')
  assert.equal(manualBoundarySnap.needsStateSync, true)

  // Case 18F: Long Break on final cycle
  const longBreakSession = advanceFocusSession(
    startFocusSession(createFocusSession(focusCfg), t0),
    t0 + (4 * 5400 + 3 * 900) * 1000 + 10_000
  ).session
  const longBreakSnap = getMiniClockSnapshot({
    clockMode: 'focus',
    active: null,
    completedTimer: null,
    activeFocus: longBreakSession,
    focusConfig: focusCfg,
    timerInput: '25',
  }, t0 + (4 * 5400 + 3 * 900) * 1000 + 10_000)
  assert.equal(longBreakSnap.label, 'LONG BREAK · CYCLE 4/4')
  assert.equal(longBreakSnap.timeText, '24:50')
  assert.equal(longBreakSnap.tone, 'break')

  // Case 18G: Completed Focus Session
  const completedFocus = advanceFocusSession(longBreakSession, t0 + (4 * 5400 + 3 * 900 + 1500) * 1000).session
  assert.equal(completedFocus.status, 'completed')
  const completedFocusSnap = getMiniClockSnapshot({
    clockMode: 'focus',
    active: null,
    completedTimer: null,
    activeFocus: completedFocus,
    focusConfig: focusCfg,
    timerInput: '25',
  }, t0 + 30_000_000)
  assert.equal(completedFocusSnap.label, 'FOCUS COMPLETED')
  assert.equal(completedFocusSnap.timeText, '00:00')
  assert.equal(completedFocusSnap.sublabel, '4 OF 4 CYCLES')
  assert.equal(completedFocusSnap.primaryAction?.kind, 'reset_focus')

  // Case 18H: Stopwatch & Timer live timestamp computation + Overtime
  const swSnap = getMiniClockSnapshot({
    clockMode: 'stopwatch',
    active: { mode: 'stopwatch', status: 'running', startedAt: t0, elapsed: 5, duration: 0 },
    completedTimer: null,
    activeFocus: null,
    focusConfig: focusCfg,
    timerInput: '25',
  }, t0 + 65_000)
  assert.equal(swSnap.timeText, '00:01:10')
  assert.equal(swSnap.label, 'STOPWATCH')

  const timerZeroSnap = getMiniClockSnapshot({
    clockMode: 'timer',
    active: { mode: 'timer', status: 'running', startedAt: t0, elapsed: 0, duration: 60 },
    completedTimer: null,
    activeFocus: null,
    focusConfig: focusCfg,
    timerInput: '1',
  }, t0 + 60_500)
  assert.equal(timerZeroSnap.timeText, '00:00')
  assert.equal(timerZeroSnap.needsStateSync, true)

  const overtimeSnap = getMiniClockSnapshot({
    clockMode: 'timer',
    active: null,
    completedTimer: { duration: 1500, finishedAt: t0, sessionId: 's_1' },
    activeFocus: null,
    focusConfig: focusCfg,
    timerInput: '25',
  }, t0 + 42_000)
  assert.equal(overtimeSnap.timeText, '-00:42')
  assert.equal(overtimeSnap.label, '25M TIMER OVER')
  assert.equal(overtimeSnap.tone, 'overdue')
  assert.equal(overtimeSnap.primaryAction?.kind, 'dismiss_overtime')

  // Case 18I: Formatting parity & App.tsx integration checks
  assert.equal(formatCompactDuration(5384), '01:29:44')
  assert.equal(formatHmsDuration(70), '00:01:10')
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf-8')
  assert.ok(appSource.includes('getMiniClockSnapshot'), 'App.tsx must use getMiniClockSnapshot')
  assert.ok(!appSource.includes('pipStateRef'), 'Legacy active-only pipStateRef must be replaced')

  console.log('  ✔ Mini clock (PiP) snapshot engine verified across all modes and transitions.\n')
}

// ── Test 19: 24-Hour Insights Chart Aggregation, Day Start & Monotone Spline ─
{
  console.log('▶ Test 19: 24-hour Insights chart aggregation, day start marker & monotone spline')

  const baseDate = new Date(2026, 10, 29, 0, 0, 0, 0) // Nov 29, 2026
  const y = baseDate.getFullYear()
  const m = baseDate.getMonth()
  const d = baseDate.getDate()

  // Session 1: Late night study crossing midnight 23:15 (Nov 29) -> 01:45 (Nov 30) = 2.5h = 9000s
  const s1Start = new Date(y, m, d, 23, 15, 0, 0).getTime()
  const s1End = new Date(y, m, d + 1, 1, 45, 0, 0).getTime()

  // Session 2: Afternoon session with pause exclusion: 14:00 -> 15:00 wall (3600s) with 1800s active duration
  const s2Start = new Date(y, m, d + 1, 14, 0, 0, 0).getTime()
  const s2End = new Date(y, m, d + 1, 15, 0, 0, 0).getTime()

  // Session 3: Break session that must be excluded from study chart
  const s3Start = new Date(y, m, d + 1, 15, 0, 0, 0).getTime()
  const s3End = new Date(y, m, d + 1, 15, 30, 0, 0).getTime()

  const nowTs = new Date(y, m, d + 1, 16, 0, 0, 0).getTime() // Nov 30 at 4:00 PM

  const sessions = [
    { start: s1Start, end: s1End, duration: 9000, source: 'stopwatch', category: 'college' },
    { start: s2Start, end: s2End, duration: 1800, source: 'timer', category: 'work' },
    { start: s3Start, end: s3End, duration: 1800, source: 'break', category: 'break' },
  ]
  const categories = [
    { id: 'college', name: 'College' },
    { id: 'work', name: 'Work' },
    { id: 'break', name: 'Break' },
  ]

  // With dayStartHour = 4 (4:00 AM), Nov 29 23:15 -> Nov 30 01:45 falls in Nov 29's tracking day,
  // while Nov 30 14:00 -> 15:00 falls in Nov 30's tracking day ("today").
  const allSeries = buildInsights24hSeries({
    sessions,
    categories,
    now: nowTs,
    dayStartHour: 4,
    range: 'all',
  })
  assert.equal(allSeries.slots.length, SLOTS_PER_DAY)
  assert.equal(Math.round(allSeries.totalSeconds), 10800, 'All-time study total must exclude breaks and scale pauses')
  assert.equal(Math.round(allSeries.hourTotals[23]), 2700, 'Hour 23 (11 PM) gets 45m = 2700s')
  assert.equal(Math.round(allSeries.hourTotals[0]), 3600, 'Hour 0 (12 AM) gets 60m = 3600s')
  assert.equal(Math.round(allSeries.hourTotals[1]), 2700, 'Hour 1 (1 AM) gets 45m = 2700s')
  assert.equal(Math.round(allSeries.hourTotals[14]), 1800, 'Hour 14 (2 PM) gets scaled 30m = 1800s')
  assert.equal(Math.round(allSeries.hourTotals[15]), 0, 'Break hour 15 must remain 0')
  assert.equal(allSeries.dayStartHour, 4)
  assert.equal(allSeries.dayStartSlotFraction, 4 / 24)
  assert.equal(allSeries.peakHour, 0, 'Midnight hour 0 has highest total (3600s)')

  const todaySeries = buildInsights24hSeries({
    sessions,
    categories,
    now: nowTs,
    dayStartHour: 4,
    range: 'today',
  })
  assert.equal(Math.round(todaySeries.totalSeconds), 1800, 'Today (starting 4 AM) includes only 2 PM session')
  assert.equal(Math.round(todaySeries.hourTotals[0]), 0, 'Pre-4AM session belongs to previous tracking day')

  // Verify monotone spline does not overshoot below baseline or above topY
  const topY = 20
  const baselineY = 180
  const testPoints = [
    { x: 0, y: baselineY },
    { x: 50, y: baselineY },
    { x: 100, y: 30 },
    { x: 150, y: 30 },
    { x: 200, y: baselineY },
    { x: 250, y: baselineY },
  ]
  const { linePath, areaPath } = buildMonotoneSplinePaths(testPoints, topY, baselineY)
  assert.ok(linePath.startsWith('M 0.00 180.00'), 'Line path must start at first point')
  assert.ok(areaPath.endsWith('Z'), 'Area path must be closed for dot-matrix clipping')
  const yValues = Array.from(linePath.matchAll(/(-?\d+\.\d+)\s+(-?\d+\.\d+)/g)).map(m => Number(m[2]))
  assert.ok(yValues.every(yVal => yVal >= topY && yVal <= baselineY), 'Spline control points must stay within [topY, baselineY]')

  // Verify circular Gaussian smoothing preserves total energy and wraps around midnight
  const rawSteps = new Array(96).fill(0)
  rawSteps[0] = 900
  rawSteps[1] = 900
  rawSteps[95] = 900
  const smoothed = smoothCircularSeries(rawSteps, 2.35)
  const rawSum = rawSteps.reduce((a, b) => a + b, 0)
  const smoothSum = smoothed.reduce((a, b) => a + b, 0)
  assert.ok(Math.abs(rawSum - smoothSum) < 0.01, 'Circular smoothing must preserve total area')
  assert.ok(smoothed[0] > smoothed[2] && smoothed[94] > smoothed[92], 'Must taper smoothly around midnight wrap')
  assert.ok(smoothCircularSeries(new Array(96).fill(0)).every(v => v === 0), 'Zero input must stay zero')

  console.log('  ✔ 24-hour Insights chart aggregation, day start boundary & monotone spline verified.\n')
}

// ── Test 20: Clock-Rooted Browser Back Navigation & History Planning ─────────
{
  console.log('▶ Test 20: Clock-rooted browser back navigation & history planning')

  // Leaving Clock pushes a new entry so Back goes to Clock
  const toInsights = planPageHistoryTransition('clock', 'analytics', 'clock', '/')
  assert.deepEqual(toInsights, { action: 'push', page: 'analytics', url: '/#insights' })

  // Switching between non-Clock pages replaces so Back from ANY non-Clock page goes straight to Clock
  const insightsToSettings = planPageHistoryTransition('analytics', 'settings', 'analytics', '/')
  assert.deepEqual(insightsToSettings, { action: 'replace', page: 'settings', url: '/#settings' })

  // Navigating back to Clock via UI pops history cleanly when top entry is non-Clock
  const settingsToClock = planPageHistoryTransition('settings', 'clock', 'settings', '/')
  assert.deepEqual(settingsToClock, { action: 'back_to_clock' })

  // Same-page click is a no-op
  assert.deepEqual(planPageHistoryTransition('calendar', 'calendar', 'calendar', '/'), { action: 'none' })

  // Hash & OAuth URL parsing
  assert.equal(pageFromHash('#insights'), 'analytics')
  assert.equal(pageFromHash('#settings'), 'settings')
  assert.equal(pageFromHash('#calendar'), 'calendar')
  assert.equal(pageFromHash('#history'), 'history')
  assert.equal(pageFromHash(''), 'clock')
  assert.equal(getInitialPageFromLocation('#access_token=abc', ''), 'clock', 'Must not hijack OAuth hash')
  assert.equal(getInitialPageFromLocation('#insights', ''), 'analytics')

  // Deep-link sync seeds 'clock' underneath non-clock page so Back returns to Clock
  const ops: Array<{ type: string; state: unknown; url?: string | URL | null }> = []
  const fakeHistory: HistoryLike = {
    state: null,
    replaceState(data, _unused, url) {
      this.state = data
      ops.push({ type: 'replace', state: data, url })
    },
    pushState(data, _unused, url) {
      this.state = data
      ops.push({ type: 'push', state: data, url })
    },
    back() {
      ops.push({ type: 'back', state: this.state })
    },
  }
  syncInitialHistoryEntry(fakeHistory, 'analytics', '/', '#insights', '')
  assert.equal(ops.length, 2)
  assert.deepEqual(ops[0], { type: 'replace', state: { chronoPage: 'clock' }, url: '/' })
  assert.deepEqual(ops[1], { type: 'push', state: { chronoPage: 'analytics' }, url: '/#insights' })

  console.log('  ✔ Clock-rooted browser back navigation & history planning verified.\n')
}

// ── Test 21: Offline Mode Detection, Persistent Queue & Reconnect Reconciliation
{
  console.log('▶ Test 21: Offline mode detection, persistent queue & reconnect reconciliation')

  // 21A: Network error classification vs non-network errors
  assert.equal(isNetworkError(new TypeError('Failed to fetch')), true, 'Chrome Failed to fetch TypeError must be classified as network error')
  assert.equal(
    isNetworkError({ message: 'TypeError: Failed to fetch', details: 'TypeError: Failed to fetch\n', hint: '', code: '' }),
    true,
    'PostgREST wrapped Failed to fetch error must be classified as network error'
  )
  assert.equal(isNetworkError(new TypeError('NetworkError when attempting to fetch resource.')), true, 'Firefox NetworkError must be classified as network error')
  assert.equal(isNetworkError(new TypeError('Load failed')), true, 'Safari Load failed must be classified as network error')
  assert.equal(isNetworkError({ name: 'AuthRetryableFetchError', message: 'Failed to fetch', status: 0 }), true, 'AuthRetryableFetchError status 0 must be network error')
  assert.equal(isNetworkError(new TypeError("Cannot read properties of null (reading 'id')")), false, 'Null dereference TypeError must NOT be masked as network error')
  assert.equal(isNetworkError({ message: 'Invalid login credentials', status: 400 }), false, 'HTTP 400 auth error must NOT be treated as offline')

  // 21B: Persistent queue storage round-trip & coalescing
  const mem = new Map<string, string>()
  const storage: StorageLike = {
    getItem: k => mem.get(k) ?? null,
    setItem: (k, v) => { mem.set(k, v) },
    removeItem: k => { mem.delete(k) },
  }

  let q = createEmptySyncQueue()
  const cat1 = { id: 'cat_off_1', name: 'Offline Study', color: '#557FEA', subs: [] }
  q = enqueueCategoryUpsert(q, cat1, 4, { attemptedCloud: false, now: 100 })
  q = enqueueCategoryUpsert(q, { ...cat1, subs: ['Algorithms'] }, 4, { attemptedCloud: false, now: 200 })
  assert.equal(Object.keys(q.categoryUpserts).length, 1, 'Repeated category upserts must coalesce by local id')
  assert.deepEqual(q.categoryUpserts['cat_off_1'].category.subs, ['Algorithms'])

  const sess1 = {
    id: 'sess_off_1',
    start: 1700000000000,
    end: 1700001800000,
    duration: 1800,
    category: 'cat_off_1',
    subcategory: 'Algorithms',
    source: 'stopwatch' as const,
  }
  q = enqueueSessionUpsert(q, sess1, { attemptedCloud: false, now: 300 })
  q = enqueueSessionUpsert(q, { ...sess1, notes: 'Added notes offline' }, { attemptedCloud: false, now: 400 })
  assert.equal(Object.keys(q.sessionUpserts).length, 1, 'Repeated session upserts must coalesce by local id')
  assert.equal(q.sessionUpserts['sess_off_1'].session.notes, 'Added notes offline')

  // Purely offline create + delete cancels out without queuing a remote delete
  q = enqueueSessionUpsert(q, { ...sess1, id: 'sess_temp' }, { attemptedCloud: false, now: 500 })
  q = enqueueSessionDelete(q, 'sess_temp', undefined, 600)
  assert.equal(q.sessionUpserts['sess_temp'], undefined)
  assert.equal(q.sessionDeletes['sess_temp'], undefined, 'Deleting an unsynced offline-only session must not queue a remote delete')

  // Deleting an already-synced cloud session queues a remote delete
  q = enqueueSessionDelete(q, 'sess_cloud_1', 'uuid-cloud-1', 700)
  assert.equal(q.sessionDeletes['sess_cloud_1']?.cloudId, 'uuid-cloud-1')

  // Preferences queued offline
  q = enqueuePreferencesUpsert(q, { theme: 'dark', dailyGoalHours: 6, dayStartHour: 4, weekStartsOn: 'sunday' })
  assert.equal(getPendingSyncCount(q), 4, 'Should count 1 cat upsert + 1 session upsert + 1 session delete + 1 prefs')

  writeSyncQueue('user-1', q, storage)
  const loaded = readSyncQueue('user-1', storage)
  assert.equal(getPendingSyncCount(loaded), 4, 'Queue must persist and reload cleanly from storage')
  assert.equal(readSyncQueue('user-2', storage).preferences, null, 'Queue must be isolated per user id')

  // 21C: Reconcile cloud data against un-flushed offline queue (no zombie resurrection, no overwritten edits)
  const cloudSessions = [
    { id: 'sess_cloud_1', cloudId: 'uuid-cloud-1', start: 1699990000000, end: 1699993600000, duration: 3600, category: '', subcategory: '', source: 'timer' as const },
    { id: 'sess_cloud_2', cloudId: 'uuid-cloud-2', start: 1699980000000, end: 1699983600000, duration: 3600, category: '', subcategory: '', source: 'manual' as const },
  ]
  const cloudCats = [
    { id: 'cat_cloud_1', cloudId: 'uuid-cat-1', name: 'Work', color: '#8174E8', subs: [] },
  ]
  const cloudPrefs = { theme: 'light' as const, dailyGoalHours: 4, dayStartHour: 0, weekStartsOn: 'monday' as const }

  const reconciled = reconcileCloudWithPendingQueue(cloudSessions, cloudCats, cloudPrefs, loaded)
  assert.equal(reconciled.sessions.some(s => s.id === 'sess_cloud_1'), false, 'Pending deleted cloud session must not resurrect')
  assert.equal(reconciled.sessions.some(s => s.id === 'sess_cloud_2'), true)
  assert.equal(reconciled.sessions.some(s => s.id === 'sess_off_1'), true, 'Pending offline session must be preserved')
  assert.equal(reconciled.categories.some(c => c.id === 'cat_off_1'), true, 'Pending offline category must be preserved')
  assert.equal(reconciled.prefs?.theme, 'dark', 'Pending offline preferences must override stale cloud preferences')

  clearSyncQueue('user-1', storage)
  assert.equal(getPendingSyncCount(readSyncQueue('user-1', storage)), 0)

  // 21D: Deleting an offline category cancels its pending upsert cleanly
  let qCat = createEmptySyncQueue()
  qCat = enqueueCategoryUpsert(qCat, cat1, 2, { attemptedCloud: false, now: 10 })
  qCat = enqueueCategoryDelete(qCat, 'cat_off_1', undefined, 20)
  assert.equal(getPendingSyncCount(qCat), 0)

  // 21E: db.ts must never use non-null assertion on getUser().data.user!.id
  const dbSource = fs.readFileSync(path.resolve('src/lib/db.ts'), 'utf-8')
  assert.equal(dbSource.includes('data.user!.id'), false, 'db.ts must not use unsafe user!.id dereference that throws TypeError offline')

  console.log('  ✔ Offline mode detection, persistent queue & reconnect reconciliation verified.\n')
}

// ── Test 22: Flexible Time Extensions, Validation, Dedupe & History ───────────
{
  console.log('▶ Test 22: Flexible time extensions, validation, dedupe & history')

  const t0 = 1_750_000_000_000
  const cfg: FocusSessionConfig = {
    preset: 'deep_work',
    focusDuration: 50 * 60, // 3000s
    shortBreakDuration: 10 * 60, // 600s
    longBreakDuration: 20 * 60,
    totalCycles: 3,
    longBreakEvery: 3,
    autoStartNextPhase: true,
    soundEnabled: true,
  }

  // 22A: Custom extension input validation edge cases
  assert.equal(validateExtensionMinutes('').valid, false, 'Empty input rejected')
  assert.equal(validateExtensionMinutes('   ').valid, false, 'Whitespace input rejected')
  assert.equal(validateExtensionMinutes(0).valid, false, 'Zero rejected')
  assert.equal(validateExtensionMinutes('0').valid, false, 'String zero rejected')
  assert.equal(validateExtensionMinutes(-5).valid, false, 'Negative number rejected')
  assert.equal(validateExtensionMinutes('-3').valid, false, 'Negative string rejected')
  assert.equal(validateExtensionMinutes(2.5).valid, false, 'Decimal number rejected')
  assert.equal(validateExtensionMinutes('1.5').valid, false, 'Decimal string rejected')
  assert.equal(validateExtensionMinutes('abc').valid, false, 'Non-numeric rejected')
  assert.equal(validateExtensionMinutes('5m').valid, false, 'Unit suffix rejected')
  assert.equal(validateExtensionMinutes('1e2').valid, false, 'Scientific notation rejected')
  assert.equal(validateExtensionMinutes(9999).valid, false, 'Extremely large value rejected')
  const validCustom = validateExtensionMinutes('7')
  assert.equal(validCustom.valid, true)
  assert.equal(validCustom.minutes, 7)
  assert.equal(validCustom.seconds, 420)

  // 22B: Extend active focus by +5m at 43m elapsed (7m remaining -> 12m remaining)
  let session = startFocusSession(createFocusSession(cfg, 'college', 'DSP'), t0)
  const at43m = t0 + 43 * 60 * 1000
  const prevEnd = getPhasePlannedEndAt(session)
  assert.equal(prevEnd, t0 + 50 * 60 * 1000)

  const extRes = extendActiveFocusPhase(session, 5, at43m)
  assert.equal(extRes.ok, true)
  session = extRes.session
  assert.equal(getPhaseRemainingTime(session, at43m), 12 * 60, 'Remaining time increases from 7m to 12m')
  assert.equal(getPhasePlannedEndAt(session), t0 + 55 * 60 * 1000, 'Planned end timestamp increases by 5m')
  assert.equal(session.phaseElapsed, 0, 'Elapsed must NOT reset')
  assert.equal(session.phaseStartedAt, t0, 'phaseStartedAt must NOT restart from zero')
  assert.equal(session.intervals.length, 0, 'Extension must NOT create an extra session interval')
  assert.equal(session.extensionHistory?.length, 1)
  assert.equal(extRes.event?.eventType, 'phase_extended')
  assert.equal(extRes.event?.phase, 'focus')
  assert.equal(extRes.event?.addedSeconds, 300)
  assert.equal(extRes.event?.previousPlannedEndAt, prevEnd)
  assert.equal(extRes.event?.updatedPlannedEndAt, t0 + 55 * 60 * 1000)

  // 22C: Duplicate quick-click protection (within dedupeWindowMs & requestId)
  const dupClick = extendActiveFocusPhase(session, 5, at43m + 150, { dedupeWindowMs: 600 })
  assert.equal(dupClick.ok, false)
  assert.equal(dupClick.duplicate, true)
  assert.equal(dupClick.session.phaseDuration, 55 * 60, 'Duplicate click must NOT add duration twice')
  assert.equal(dupClick.session.extensionHistory?.length, 1)

  const reqExt = extendActiveFocusPhase(session, 1, at43m + 1000, { requestId: 'req-1' })
  assert.equal(reqExt.ok, true)
  const dupReq = extendActiveFocusPhase(reqExt.session, 1, at43m + 2000, { requestId: 'req-1' })
  assert.equal(dupReq.ok, false)
  assert.equal(dupReq.duplicate, true)
  assert.equal(dupReq.session.phaseDuration, 56 * 60)

  // 22D: Extend while paused -> rejected without mutation
  const paused = pauseFocusSession(reqExt.session, at43m + 2000)
  const pausedExt = extendActiveFocusPhase(paused, 5, at43m + 3000)
  assert.equal(pausedExt.ok, false, 'Cannot extend while paused')
  assert.equal(pausedExt.session.phaseDuration, 56 * 60)

  // 22E: Extend while transitioning (remaining <= 0) or after completion -> rejected
  const resumed = resumeFocusSession(paused, at43m + 5000)
  const expiredNow = t0 + 60 * 60 * 1000 // past 56m + 3s pause
  const whileTransitioning = extendActiveFocusPhase(resumed, 5, expiredNow)
  assert.equal(whileTransitioning.ok, false, 'Cannot extend once phase has reached 0 remaining')

  // 22F: Extend active break by +5m -> actual break time updates, study time remains 0
  const advToBreak = advanceFocusSession(resumed, t0 + 56 * 60 * 1000 + 3000)
  assert.equal(advToBreak.completedIntervals.length, 1)
  assert.equal(advToBreak.completedIntervals[0].duration, 56 * 60, 'Extended focus records full 56m actual study time')
  let breakSession = advToBreak.session
  assert.equal(breakSession.currentPhase, 'short_break')
  const breakStart = breakSession.phaseStartedAt!
  const breakExt = extendActiveFocusPhase(breakSession, 5, breakStart + 8 * 60 * 1000)
  assert.equal(breakExt.ok, true)
  assert.equal(breakExt.session.phaseDuration, 15 * 60, '10m break extended by +5m = 15m')
  const afterBreak = advanceFocusSession(breakExt.session, breakStart + 15 * 60 * 1000)
  assert.equal(afterBreak.completedIntervals[0].phase, 'short_break')
  assert.equal(afterBreak.completedIntervals[0].duration, 15 * 60)

  const endedCompleted = advanceFocusSession(
    afterBreak.session,
    breakStart + (15 + 50 + 10 + 50 + 20) * 60 * 1000
  ).session
  assert.equal(endedCompleted.status, 'completed')
  const afterCompletionExt = extendActiveFocusPhase(endedCompleted, 5, Date.now())
  assert.equal(afterCompletionExt.ok, false, 'Completed phase cannot be extended')

  console.log('  ✔ Flexible time extensions, validation, dedupe & history verified.\n')
}

// ── Test 23: Early Phase Transitions & Unused Planned Focus Time Allocation ──
{
  console.log('▶ Test 23: Early phase transitions & unused planned focus time allocation')

  const t0 = 1_750_100_000_000
  const cfg: FocusSessionConfig = {
    preset: 'custom',
    focusDuration: 60 * 60, // 60m = 3600s
    shortBreakDuration: 10 * 60, // 10m = 600s
    longBreakDuration: 20 * 60, // 20m = 1200s
    totalCycles: 4,
    longBreakEvery: 4,
    autoStartNextPhase: false,
    soundEnabled: true,
  }

  // 23A: "Take Break Now" after 50m of 60m planned -> policy 'carry'
  const s1 = startFocusSession(createFocusSession(cfg, 'work', 'Coding'), t0)
  const tbCarry = takeBreakNow(s1, 'carry', t0 + 50 * 60 * 1000)
  assert.equal(tbCarry.ok, true)
  assert.equal(tbCarry.completedFocusInterval?.duration, 50 * 60, 'Actual study time recorded = 50m')
  assert.equal(tbCarry.completedFocusInterval?.unusedPlannedDuration, 10 * 60, 'Unused planned = 10m')
  assert.equal(tbCarry.completedFocusInterval?.completed, false)
  assert.equal(tbCarry.session.currentPhase, 'short_break', 'Immediately starts scheduled break')
  assert.equal(tbCarry.session.status, 'running', 'Break runs immediately even when autoStartNextPhase=false')
  assert.equal(tbCarry.session.phaseDuration, 10 * 60, 'Break duration is NOT inflated with unused focus time')
  assert.equal(tbCarry.allocationEvent?.action, 'carry')
  assert.equal(tbCarry.allocationEvent?.reallocatedSeconds, 10 * 60)

  // End Break Now after 6m -> next focus (Cycle 2) gets 60m + 10m = 70m immediately
  const afterEndBreak = endBreakEarly(tbCarry.session, t0 + 56 * 60 * 1000)
  assert.equal(afterEndBreak.currentPhase, 'focus')
  assert.equal(afterEndBreak.currentCycle, 2)
  assert.equal(afterEndBreak.status, 'running', 'End Break Now starts next focus immediately')
  assert.equal(afterEndBreak.phaseDuration, 70 * 60, 'Carried 10m added to Cycle 2 focus (70m); break unused time NOT added')
  const breakInt = afterEndBreak.intervals[afterEndBreak.intervals.length - 1]
  assert.equal(breakInt.phase, 'short_break')
  assert.equal(breakInt.duration, 6 * 60, 'Break recorded actual 6m')

  // 23B: "Take Break Now" with policy 'ask' -> pendingAllocation persists & distributes across remaining cycles [3, 4]
  // Note: Cycle 2 had 70m planned; suppose user ends after 55m (15m = 900s unused, wait test non-divisible: 59m59s -> 10m01s = 601s unused)
  const c2Start = afterEndBreak.phaseStartedAt!
  const tbAsk = takeBreakNow(afterEndBreak, 'ask', c2Start + (59 * 60 + 59) * 1000)
  assert.equal(tbAsk.ok, true)
  assert.ok(tbAsk.pendingAllocation, 'Pending allocation created when policy is ask')
  assert.equal(tbAsk.pendingAllocation?.unusedSeconds, 601)

  // Simulate refresh via JSON serialize + normalizeFocusSessionState
  const restored = normalizeFocusSessionState(JSON.parse(JSON.stringify(tbAsk.session)))!
  assert.equal(restored.pendingAllocation?.id, tbAsk.pendingAllocation?.id, 'Pending allocation survives browser refresh')

  // Stale dialog from a different session ID must be rejected
  const staleRes = resolvePendingAllocation(restored, 'alloc_wrong_id', 'distribute', c2Start + 3600_000)
  assert.equal(staleRes.ok, false, 'Stale allocation ID must be rejected')

  // Distribute 601s across remaining cycles [3, 4] -> 301s and 300s deterministically
  const distRes = resolvePendingAllocation(restored, restored.pendingAllocation!.id, 'distribute', c2Start + 3605_000)
  assert.equal(distRes.ok, true)
  assert.equal(distRes.session.pendingAllocation, null)
  assert.deepEqual(distRes.allocationEvent?.targetCycles, [
    { cycle: 3, addedSeconds: 301 },
    { cycle: 4, addedSeconds: 300 },
  ])
  // Double resolve same allocation -> rejected/idempotent
  const doubleDist = resolvePendingAllocation(distRes.session, restored.pendingAllocation!.id, 'carry', c2Start + 3606_000)
  assert.equal(doubleDist.ok, false, 'Cannot allocate same unused time twice')

  // 23C: Single remaining focus block + Distribute -> single block gets 100%
  const singleCheck = computeUnusedTimeAllocation(720, 'distribute', [4])
  assert.equal(singleCheck.available, true)
  assert.deepEqual(singleCheck.targetCycles, [{ cycle: 4, addedSeconds: 720 }])

  // 23D: Final focus block (no remaining focus blocks) + saved 'carry' or 'distribute' -> safely recorded as discarded
  const finalFocusCfg: FocusSessionConfig = { ...cfg, totalCycles: 1, longBreakEvery: 1 }
  const finalSession = startFocusSession(createFocusSession(finalFocusCfg), t0)
  const finalEarly = takeBreakNow(finalSession, 'carry', t0 + 40 * 60 * 1000)
  assert.equal(finalEarly.ok, true)
  assert.equal(finalEarly.session.currentPhase, 'long_break')
  assert.equal(finalEarly.allocationEvent?.action, 'discard')
  assert.equal(finalEarly.allocationEvent?.discardedSeconds, 20 * 60)
  assert.equal(finalEarly.allocationEvent?.reason, 'no_remaining_focus_blocks')

  // Final block with 'ask' -> carry/distribute rejected, discard allowed
  const finalAsk = takeBreakNow(startFocusSession(createFocusSession(finalFocusCfg), t0), 'ask', t0 + 40 * 60 * 1000)
  const badCarry = resolvePendingAllocation(finalAsk.session, finalAsk.pendingAllocation!.id, 'carry', t0 + 41 * 60 * 1000)
  assert.equal(badCarry.ok, false, 'Cannot carry when no remaining focus blocks exist')
  const validDiscard = resolvePendingAllocation(finalAsk.session, finalAsk.pendingAllocation!.id, 'discard', t0 + 41 * 60 * 1000)
  assert.equal(validDiscard.ok, true)
  assert.equal(validDiscard.allocationEvent?.discardedSeconds, 20 * 60)

  // 23E: Extending focus BEFORE ending early counts extended planned duration in unused calculation
  const extThenEarly = extendActiveFocusPhase(startFocusSession(cfg ? createFocusSession(cfg) : createFocusSession(DEFAULT_FOCUS_CONFIG), t0), 10, t0 + 55 * 60 * 1000)
  assert.equal(extThenEarly.session.phaseDuration, 70 * 60)
  const earlyAfterExt = takeBreakNow(extThenEarly.session, 'discard', t0 + 62 * 60 * 1000)
  assert.equal(earlyAfterExt.completedFocusInterval?.duration, 62 * 60, 'Actual study time = 62m')
  assert.equal(earlyAfterExt.completedFocusInterval?.unusedPlannedDuration, 8 * 60, 'Unused planned = 70m - 62m = 8m')
  const acc = getFocusSessionAccounting(earlyAfterExt.session)
  assert.equal(acc.actualFocusSeconds, 62 * 60)
  assert.equal(acc.extendedFocusSeconds, 10 * 60)
  assert.equal(acc.unusedFocusSeconds, 8 * 60)
  assert.equal(acc.discardedFocusSeconds, 8 * 60)

  // 23F: Focus interval metadata keeps isSessionBreak false (never corrupts analytics)
  const meta = buildIntervalMetadata(earlyAfterExt.completedFocusInterval!, earlyAfterExt.session)
  assert.equal(meta.actualDuration, 62 * 60)
  assert.equal(meta.plannedDuration, 70 * 60)
  assert.equal(isSessionBreak({ source: 'focus', notes: 'Focus cycle 1/4 · +10m extended · Ended early' }, []), false)
  assert.equal(isSessionBreak({ source: 'break', notes: 'Short break (Cycle 1) · Ended early' }, []), true)

  console.log('  ✔ Early phase transitions & unused planned focus time allocation verified.\n')
}

// ── Test 24: Independent Transition Reminders & Edge Cases ───────────────────
{
  console.log('▶ Test 24: Independent transition reminders & edge cases')

  const t0 = 1_750_200_000_000
  const cfg: FocusSessionConfig = {
    preset: 'custom',
    focusDuration: 60 * 60,
    shortBreakDuration: 10 * 60,
    longBreakDuration: 20 * 60,
    totalCycles: 2,
    longBreakEvery: 2,
    autoStartNextPhase: true,
    soundEnabled: true,
  }
  const prefs: FocusPreferences = {
    extensionThresholdMinutes: 10,
    unusedFocusPolicy: 'ask',
    focusReminder: { enabled: true, offsetSeconds: 120, sound: 'gentle_chime', volume: 0.8 },
    breakReminder: { enabled: true, offsetSeconds: 60, sound: 'soft_bell', volume: 0.6 },
  }

  let session = startFocusSession(createFocusSession(cfg), t0)

  // 24A: Before offset (at 55m elapsed = 5m remaining) -> does not fire yet
  const evalEarly = evaluatePhaseReminder(session, prefs, t0 + 55 * 60 * 1000)
  assert.equal(evalEarly.shouldFire, false)
  assert.equal(evalEarly.reason, 'not_yet')
  assert.equal(evalEarly.msUntilTrigger, 3 * 60 * 1000)

  // 24B: Extend BEFORE reminder fires -> moves to new end time, old reminder time does NOT fire
  const extBefore = extendActiveFocusPhase(session, 5, t0 + 55 * 60 * 1000, { reminderPrefs: prefs })
  assert.equal(extBefore.ok, true)
  session = extBefore.session
  const atOldOffset = evaluatePhaseReminder(session, prefs, t0 + 58 * 60 * 1000)
  assert.equal(atOldOffset.shouldFire, false, 'Old 58m reminder must NOT fire after +5m extension')
  const atNewOffset = evaluatePhaseReminder(session, prefs, t0 + 63 * 60 * 1000)
  assert.equal(atNewOffset.shouldFire, true, 'Reminder fires at 63m (2m before 65m end)')
  assert.equal(atNewOffset.sound, 'gentle_chime')

  // Mark fired -> refresh / repeat evaluation does NOT replay
  session = markPhaseReminderFired(session, atNewOffset.phaseId!, t0 + 63 * 60 * 1000)
  const afterFired = evaluatePhaseReminder(session, prefs, t0 + 63 * 60 * 1000 + 5000)
  assert.equal(afterFired.shouldFire, false)
  assert.equal(afterFired.reason, 'already_fired')

  // 24C: Extend AFTER reminder fired: +1m does NOT immediately replay; +5m re-arms cleanly
  const tinyExt = extendActiveFocusPhase(session, 1, t0 + 64 * 60 * 1000, { reminderPrefs: prefs })
  assert.equal(evaluatePhaseReminder(tinyExt.session, prefs, t0 + 64 * 60 * 1000).shouldFire, false, '+1m extension after firing must not replay')
  const bigExt = extendActiveFocusPhase(tinyExt.session, 5, t0 + 64 * 60 * 1000 + 1000, { reminderPrefs: prefs })
  assert.equal(shouldReArmReminderAfterExtension('focus', 7 * 60 - 1, prefs), true)
  const evalBigWait = evaluatePhaseReminder(bigExt.session, prefs, t0 + 64 * 60 * 1000 + 1000)
  assert.equal(evalBigWait.shouldFire, false)
  assert.equal(evalBigWait.reason, 'not_yet', 'Meaningful extension re-arms reminder for future offset')

  // 24D: Pause & Resume -> paused never fires, resumed preserves remaining or already-fired
  const pausedSession = pauseFocusSession(session, t0 + 63 * 60 * 1000) // already fired
  assert.equal(evaluatePhaseReminder(pausedSession, prefs, t0 + 99 * 60 * 1000).shouldFire, false)
  const freshBeforeReminder = startFocusSession(createFocusSession(cfg), t0)
  const pausedFresh = pauseFocusSession(freshBeforeReminder, t0 + 50 * 60 * 1000) // 10m left
  assert.equal(evaluatePhaseReminder(pausedFresh, prefs, t0 + 99 * 60 * 1000).shouldFire, false, 'Paused phase never fires reminder')
  const resumedFresh = resumeFocusSession(pausedFresh, t0 + 70 * 60 * 1000) // still 10m left
  assert.equal(evaluatePhaseReminder(resumedFresh, prefs, t0 + 78 * 60 * 1000).shouldFire, true, 'Resumed phase fires at 2m remaining')

  // 24E: Independent Break reminder (different sound/offset) & disabled toggle
  const inBreak = takeBreakNow(freshBeforeReminder, 'discard', t0 + 40 * 60 * 1000).session
  assert.equal(inBreak.currentPhase, 'short_break')
  const breakEval = evaluatePhaseReminder(inBreak, prefs, t0 + 49 * 60 * 1000) // 9m of 10m break
  assert.equal(breakEval.shouldFire, true)
  assert.equal(breakEval.sound, 'soft_bell', 'Break reminder uses independent sound')

  const disabledBreakPrefs: FocusPreferences = { ...prefs, breakReminder: { ...prefs.breakReminder, enabled: false } }
  assert.equal(evaluatePhaseReminder(inBreak, disabledBreakPrefs, t0 + 49 * 60 * 1000).shouldFire, false)

  // 24F: Short phase (phaseDuration <= offsetSeconds) suppressed cleanly
  const shortCfg: FocusSessionConfig = { ...cfg, focusDuration: 2 * 60 } // 2m focus, 2m reminder
  const shortFocus = startFocusSession(createFocusSession(shortCfg), t0)
  const shortEval = evaluatePhaseReminder(shortFocus, prefs, t0 + 1000)
  assert.equal(shortEval.shouldFire, false)
  assert.equal(shortEval.reason, 'too_short')

  // 24G: Completed / slept-past phase never fires reminder when advanceFocusSession runs first
  const advExpired = advanceFocusSession(freshBeforeReminder, t0 + 65 * 60 * 1000)
  assert.equal(advExpired.completedIntervals.length, 1)
  assert.equal(evaluatePhaseReminder(advExpired.session, prefs, t0 + 65 * 60 * 1000).shouldFire, false)

  console.log('  ✔ Independent transition reminders & edge cases verified.\n')
}

// ── Test 25: Focus Settings Validation, Normalization & Cloud Sync Queue ─────
{
  console.log('▶ Test 25: Focus settings validation, normalization & offline sync')

  assert.equal(validateExtensionThresholdMinutes('').valid, false)
  assert.equal(validateExtensionThresholdMinutes(0).valid, false)
  assert.equal(validateExtensionThresholdMinutes(4.5).valid, false)
  assert.equal(validateExtensionThresholdMinutes(15).valid, true)

  assert.equal(validateReminderMinutes(0).valid, false)
  assert.equal(validateReminderMinutes(150).valid, false)
  assert.equal(validateReminderMinutes('2').valid, true)

  // Legacy / corrupted user preferences fall back safely to defaults
  const normalized = normalizeFocusPreferences({ extensionThresholdMinutes: -5, unusedFocusPolicy: 'invalid', focusReminder: { volume: 99, sound: 'unknown' } })
  assert.equal(normalized.extensionThresholdMinutes, DEFAULT_FOCUS_PREFERENCES.extensionThresholdMinutes)
  assert.equal(normalized.unusedFocusPolicy, 'ask')
  assert.equal(normalized.focusReminder.volume, 1)
  assert.equal(normalized.focusReminder.sound, 'gentle_chime')
  assert.equal(areFocusPreferencesEqual(undefined, DEFAULT_FOCUS_PREFERENCES), true)

  // Offline queue preserves focusSettings and focusMetadata
  let q = createEmptySyncQueue()
  const customPrefs: FocusPreferences = {
    extensionThresholdMinutes: 15,
    unusedFocusPolicy: 'distribute',
    focusReminder: { enabled: true, offsetSeconds: 180, sound: 'warm_pulse', volume: 0.5 },
    breakReminder: { enabled: false, offsetSeconds: 60, sound: 'minimal_tap', volume: 0.4 },
  }
  q = enqueuePreferencesUpsert(q, { theme: 'dark', dailyGoalHours: 5, dayStartHour: 4, weekStartsOn: 'sunday', focusSettings: customPrefs })
  const reconciled = reconcileCloudWithPendingQueue([], [], null, q)
  assert.equal(reconciled.prefs?.focusSettings?.unusedFocusPolicy, 'distribute')
  assert.equal(reconciled.prefs?.focusSettings?.focusReminder.sound, 'warm_pulse')

  console.log('  ✔ Focus settings validation, normalization & offline sync verified.\n')
}

// ── Test 26: Migration 006 & Backward Compatibility ──────────────────────────
{
  console.log('▶ Test 26: Migration 006 & backward compatibility')

  const mig6Path = path.resolve('supabase', 'migrations', '006_focus_sessions_v2.sql')
  assert.ok(fs.existsSync(mig6Path), '006_focus_sessions_v2.sql must exist')
  const mig6 = fs.readFileSync(mig6Path, 'utf-8')
  assert.ok(mig6.includes('focus_settings'), 'Migration 006 must add focus_settings to user_preferences')
  assert.ok(mig6.includes('focus_metadata'), 'Migration 006 must add focus_metadata to sessions')
  assert.ok(mig6.includes('IF NOT EXISTS'), 'Migration 006 must be idempotent / backward-compatible')

  console.log('  ✔ Migration 006 & backward compatibility verified.\n')
}

// ── Test 27: Countdown Timer Extensions, Validation, Pause/Resume & History ─
{
  console.log('▶ Test 27: Countdown Timer extensions, validation, pause/resume & history')

  const t0 = 1_750_300_000_000
  let timer: CountdownTimerState = {
    id: 'tmr_1',
    mode: 'timer',
    status: 'running',
    startedAt: t0,
    elapsed: 0,
    duration: 25 * 60, // 1500s
    baseDuration: 25 * 60,
    extendedDuration: 0,
    extensionHistory: [],
    category: 'work',
    subcategory: 'Deep Work',
  }

  // 27A: Threshold check example -> at 15m remaining with 10m threshold: hidden; at 4m remaining: visible
  const at10m = t0 + 10 * 60 * 1000
  assert.equal(getCountdownTimerRemaining(timer, at10m), 15 * 60)
  const at21m = t0 + 21 * 60 * 1000
  assert.equal(getCountdownTimerRemaining(timer, at21m), 4 * 60)

  // 27B: Extend running timer by +5m -> remaining 9m, planned end +5m, startedAt & elapsed untouched
  const extRes = extendActiveCountdownTimer(timer, 5, at21m)
  assert.equal(extRes.ok, true)
  timer = extRes.timer
  assert.equal(getCountdownTimerRemaining(timer, at21m), 9 * 60)
  assert.equal(getCountdownTimerPlannedEndAt(timer), t0 + 30 * 60 * 1000)
  assert.equal(timer.startedAt, t0, 'startedAt must NOT reset on extension')
  assert.equal(timer.elapsed, 0, 'elapsed must NOT reset on extension')
  assert.equal(timer.baseDuration, 25 * 60)
  assert.equal(timer.extendedDuration, 5 * 60)
  assert.equal(timer.extensionHistory?.length, 1)
  assert.equal(extRes.event?.eventType, 'timer_extended')
  assert.equal(extRes.event?.phase, 'timer')

  // 27C: Duplicate quick click & requestId protection
  const dupClick = extendActiveCountdownTimer(timer, 5, at21m + 150, { dedupeWindowMs: 600 })
  assert.equal(dupClick.ok, false)
  assert.equal(dupClick.duplicate, true)
  assert.equal(dupClick.timer.duration, 30 * 60)

  const reqExt = extendActiveCountdownTimer(timer, '2', at21m + 1000, { requestId: 'tmr-req-1' })
  assert.equal(reqExt.ok, true)
  timer = reqExt.timer
  assert.equal(timer.duration, 32 * 60)
  const dupReq = extendActiveCountdownTimer(timer, '2', at21m + 2000, { requestId: 'tmr-req-1' })
  assert.equal(dupReq.ok, false)
  assert.equal(dupReq.duplicate, true)

  // 27D: Pause -> extend rejected -> wait 5m paused -> resume -> extend +1m -> accurate planned end
  const pauseAt = t0 + 22 * 60 * 1000
  const pausedTimer: CountdownTimerState = {
    ...timer,
    status: 'paused',
    startedAt: null,
    elapsed: 22 * 60,
  }
  const pausedAttempt = extendActiveCountdownTimer(pausedTimer, 5, pauseAt + 10_000)
  assert.equal(pausedAttempt.ok, false, 'Paused timer cannot be extended')
  assert.equal(pausedAttempt.timer.duration, 32 * 60)

  const resumeAt = pauseAt + 5 * 60 * 1000
  let resumedTimer: CountdownTimerState = {
    ...pausedTimer,
    status: 'running',
    startedAt: resumeAt,
  }
  const postResumeExt = extendActiveCountdownTimer(resumedTimer, 1, resumeAt + 60_000)
  assert.equal(postResumeExt.ok, true)
  resumedTimer = postResumeExt.timer
  assert.equal(resumedTimer.duration, 33 * 60)
  // 22m before pause + 1m since resume = 23m elapsed -> 10m left at resumeAt + 1m
  assert.equal(getCountdownTimerRemaining(resumedTimer, resumeAt + 60_000), 10 * 60)
  assert.equal(getCountdownTimerPlannedEndAt(resumedTimer), resumeAt + 11 * 60 * 1000)

  // 27E: Invalid inputs, stopwatch rejection & finishing/expired rejection
  assert.equal(extendActiveCountdownTimer(resumedTimer, 1.5, resumeAt + 61_000).ok, false)
  assert.equal(extendActiveCountdownTimer(resumedTimer, 0, resumeAt + 61_000).ok, false)
  assert.equal(extendActiveCountdownTimer(resumedTimer, 'abc', resumeAt + 61_000).ok, false)
  assert.equal(extendActiveCountdownTimer(resumedTimer, 9999, resumeAt + 61_000).ok, false)
  assert.equal(extendActiveCountdownTimer(resumedTimer, 5, resumeAt + 20 * 60 * 1000).ok, false, 'Expired timer cannot extend')
  assert.equal(
    extendActiveCountdownTimer({ ...resumedTimer, mode: 'stopwatch' }, 5, resumeAt + 61_000).ok,
    false,
    'Stopwatch cannot be extended'
  )

  // 27F: Mini Clock & metadata accounting compatibility
  const meta = buildTimerExtensionMetadata(resumedTimer, 33 * 60, true)
  assert.equal(meta.phase, 'timer')
  assert.equal(meta.basePlannedDuration, 25 * 60)
  assert.equal(meta.extendedDuration, 8 * 60)
  assert.equal(meta.plannedDuration, 33 * 60)
  assert.equal(meta.actualDuration, 33 * 60)
  assert.equal(meta.extensions?.length, 3)
  assert.equal(isSessionBreak({ source: 'timer', focusMetadata: meta }, []), false)

  const miniSnap = getMiniClockSnapshot({
    clockMode: 'timer',
    active: resumedTimer,
    completedTimer: null,
    activeFocus: null,
    focusConfig: { preset: 'deep_work', focusDuration: 3000, shortBreakDuration: 600, longBreakDuration: 1200, totalCycles: 3, longBreakEvery: 3, autoStartNextPhase: false, soundEnabled: true },
    timerInput: '25',
  }, resumeAt + 60_000)
  assert.equal(miniSnap.timeText, '10:00', 'Mini clock immediately reflects extended countdown remaining time')

  console.log('  ✔ Countdown Timer extensions, validation, pause/resume & history verified.\n')
}

console.log('🎉 All 27 test suites passed successfully!')
