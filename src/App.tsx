import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowUpRight, BarChart3, Bell, CalendarDays, Check, ChevronDown,
  ChevronLeft, ChevronRight, Clock3, Cloud, CloudOff, Coffee, Download, FastForward, History,
  LogIn, LogOut, Maximize2, Menu, Minimize2, Moon, MoreHorizontal, PanelLeft,
  PanelLeftClose, PanelLeftOpen, Pause, Play, Plus, RotateCcw,
  Settings, Sidebar, Sparkles, Sun, Target, Timer, Trash2, Type, Upload, Volume2, X
} from 'lucide-react'
import { LiquidGlass } from './components/LiquidGlass'
import { InsightsLineChart } from './components/InsightsLineChart'
import { LoginScreen } from './components/LoginScreen'
import { MigrationModal } from './components/MigrationModal'
import { SyncStatus, CloudIndicator } from './components/SyncStatus'
import { useAuth } from './hooks/useAuth'
import { useSync } from './hooks/useSync'
import { hasMigratableData, readLocalData } from './lib/migration'
import type { AppSession, AppCategory, AppPreferences } from './lib/db'
import {
  getTrackingDate,
  getTrackingDateKey,
  getDayBoundaryRange,
  getSessionDayOverlap,
  getWeekRange,
  getCalendarDayDetails,
  formatDurationHuman,
  isSessionBreak,
  type WeekStartPreference,
} from './lib/dateUtils'
import {
  type FocusPreset,
  type FocusPhase,
  type FocusSessionStatus,
  type FocusSessionConfig,
  type FocusSessionState,
  type FocusIntervalRecord,
  type FocusIntervalMetadata,
  type CountdownTimerState,
  type UnusedFocusResolutionAction,
  DEFAULT_FOCUS_CONFIG,
  FOCUS_PRESETS,
  createFocusSession,
  startFocusSession,
  pauseFocusSession,
  resumeFocusSession,
  skipBreak,
  endFocusSession,
  advanceFocusSession,
  extendActiveFocusPhase,
  extendActiveCountdownTimer,
  takeBreakNow,
  resolvePendingAllocation,
  markPhaseReminderFired,
  getNextPhaseInfo,
  getRemainingFocusCycles,
  computeUnusedTimeAllocation,
  validateExtensionMinutes,
  normalizeFocusSessionState,
  buildIntervalMetadata,
  buildTimerExtensionMetadata,
  getPhaseRemainingTime,
  calculateEstimatedSessionDuration,
  getFocusSessionTotals,
  getFocusSessionAccounting,
} from './lib/focusSession'
import {
  type FocusPreferences,
  type UnusedFocusTimePolicy,
  DEFAULT_FOCUS_PREFERENCES,
  EXTENSION_THRESHOLD_PRESETS,
  normalizeFocusPreferences,
  areFocusPreferencesEqual,
  validateExtensionThresholdMinutes,
  validateReminderMinutes,
  evaluatePhaseReminder,
} from './lib/focusReminders'
import {
  REMINDER_SOUND_OPTIONS,
  type ReminderSoundId,
  installAudioGestureListeners,
  markAudioUserInteraction,
  playChronoSound,
} from './lib/soundEffects'
import {
  formatCompactDuration,
  formatHmsDuration,
  getMiniClockSnapshot,
  type MiniClockActionKind,
  type MiniClockInput,
} from './lib/miniClock'
import {
  buildInsights24hSeries,
  formatHour12,
  type InsightsSessionInput,
} from './lib/insightsChart'
import {
  type AppPage,
  PAGE_HASHES,
  getInitialPageFromLocation,
  isOAuthCallbackUrl,
  isValidAppPage,
  pageFromHash,
  planPageHistoryTransition,
  syncInitialHistoryEntry,
} from './lib/navigation'

export type AppFont = 'inter' | 'manrope' | 'space-grotesk' | 'jetbrains-mono'
export type ClockFont = 'inter' | 'manrope' | 'space-grotesk' | 'jetbrains-mono'
export type ClockStyle = 'clean' | 'digital' | 'rounded'
export type SidebarMode = 'expanded' | 'compact' | 'hidden'

type Category = AppCategory & { id: string; name: string; color: string; subs: string[] }
type Session = AppSession & { id: string; start: number; end: number; duration: number; category: string; subcategory: string; source: 'stopwatch' | 'timer' | 'manual' | 'focus' | 'break'; notes?: string; parentSessionId?: string; focusMetadata?: FocusIntervalMetadata }
type Active = CountdownTimerState
type Page = AppPage
type ChronoToast = { id: string; title: string; message: string; tone: 'focus' | 'break' | 'info' | 'warning' }

const starterCategories: Category[] = [
  { id: 'college', name: 'College', color: '#557FEA', subs: ['Lectures', 'DSP', 'Machine Learning', 'Embedded Systems', 'Assignments', 'Exams'] },
  { id: 'learning', name: 'Personal learning', color: '#6AA9B8', subs: ['Programming', 'Reading', 'Online courses', 'Philosophy'] },
  { id: 'work', name: 'Work', color: '#8174E8', subs: ['Projects', 'Freelancing', 'Internship'] },
  { id: 'personal', name: 'Personal', color: '#8892A4', subs: ['Exercise', 'Reading', 'Other'] },
]

const STORE = 'chrono-v1'
const RELEASE_SUMMARY_KEY = 'chrono-whats-new-seen-v2'

const fmt = formatCompactDuration
const fmtHms = formatHmsDuration
const durationLabel = (seconds: number) => { const h=Math.floor(seconds/3600), m=Math.floor((seconds%3600)/60); return h ? `${h}h ${m}m` : `${m}m` }
const dateKey = (t: number) => { const d=new Date(t); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}` }
const prettyDate = (t: number) => new Date(t).toLocaleDateString(undefined,{weekday:'short',month:'short',day:'numeric'})
const timeLabel = (t: number) => new Date(t).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'})
const uid = () => Math.random().toString(36).slice(2,10)

const playTimerChime = () => {
  playChronoSound('phase_complete', { volume: 0.75, dedupeKey: 'phase_complete' })
}

function readStore() {
  try {
    const raw=localStorage.getItem(STORE);
    if(raw) {
      const parsed = JSON.parse(raw)
      return {
        sessions: (parsed.sessions || []) as Session[],
        categories: (parsed.categories || starterCategories) as Category[],
        active: (parsed.active || null) as Active|null,
        theme: (parsed.theme || 'light') as 'light'|'dark',
        goal: (parsed.goal ?? '4') as string,
        appFont: (parsed.appFont || 'inter') as AppFont,
        clockFont: (parsed.clockFont || 'inter') as ClockFont,
        clockStyle: (parsed.clockStyle || 'clean') as ClockStyle,
        sidebarMode: (parsed.sidebarMode || 'expanded') as SidebarMode,
        dayStartHour: typeof parsed.dayStartHour === 'number' ? parsed.dayStartHour : 0,
        weekStartsOn: (parsed.weekStartsOn === 'sunday' ? 'sunday' : 'monday') as WeekStartPreference,
        activeFocus: (parsed.activeFocus ? normalizeFocusSessionState(parsed.activeFocus) : null) as FocusSessionState | null,
        focusConfig: (parsed.focusConfig ? { ...DEFAULT_FOCUS_CONFIG, ...parsed.focusConfig } : DEFAULT_FOCUS_CONFIG) as FocusSessionConfig,
        focusPreferences: normalizeFocusPreferences(parsed.focusPreferences),
      }
    }
  } catch { /* ignore damaged local cache */ }
  return {
    sessions: [] as Session[],
    categories: starterCategories,
    active: null as Active|null,
    theme: 'light' as 'light'|'dark',
    goal: '4',
    appFont: 'inter' as AppFont,
    clockFont: 'inter' as ClockFont,
    clockStyle: 'clean' as ClockStyle,
    sidebarMode: 'expanded' as SidebarMode,
    dayStartHour: 0,
    weekStartsOn: 'monday' as WeekStartPreference,
    activeFocus: null as FocusSessionState | null,
    focusConfig: DEFAULT_FOCUS_CONFIG,
    focusPreferences: normalizeFocusPreferences(null),
  }
}

const APP_FONTS: { id: AppFont; name: string; tag: string; sample: string; family: string }[] = [
  { id: 'inter', name: 'Inter', tag: 'Clean & modern', sample: 'Focus on what matters most · 12:45', family: "var(--font-inter)" },
  { id: 'manrope', name: 'Manrope', tag: 'Rounded & elegant', sample: 'Every single minute counts · 12:45', family: "var(--font-manrope)" },
  { id: 'space-grotesk', name: 'Space Grotesk', tag: 'Technical & contemporary', sample: 'Built for structured focus · 12:45', family: "var(--font-space-grotesk)" },
  { id: 'jetbrains-mono', name: 'JetBrains Mono', tag: 'Monospaced precision', sample: '100% focused session · 12:45', family: "var(--font-jetbrains-mono)" },
]

const CLOCK_FONTS: { id: ClockFont; name: string; tag: string; family: string }[] = [
  { id: 'inter', name: 'Inter', tag: 'Modern geometric', family: "var(--font-inter)" },
  { id: 'manrope', name: 'Manrope', tag: 'Curved geometry', family: "var(--font-manrope)" },
  { id: 'space-grotesk', name: 'Space Grotesk', tag: 'Technical display', family: "var(--font-space-grotesk)" },
  { id: 'jetbrains-mono', name: 'JetBrains Mono', tag: 'Monospace code', family: "var(--font-jetbrains-mono)" },
]

const CLOCK_STYLES: { id: ClockStyle; name: string; description: string }[] = [
  { id: 'clean', name: 'Clean', description: 'Balanced sans-serif weight with natural kerning' },
  { id: 'digital', name: 'Digital', description: 'Monospaced technical appearance with sharper glow' },
  { id: 'rounded', name: 'Rounded', description: 'Soft, contemporary pill-like contours and heavier weight' },
]

declare global { interface Window { documentPictureInPicture?: { requestWindow: (options?: {width?:number;height?:number}) => Promise<Window> } } }

export default function App() {
  const { isConfigured, user, loading: authLoading, error: authError, success: authSuccess, signIn, signUp, signInWithGoogle, signOut, resetPassword, clearError } = useAuth()

  const initial = useRef(readStore()).current
  const [sessions,setSessions] = useState<Session[]>(initial.sessions)
  const [categories,setCategories] = useState<Category[]>(initial.categories)
  const [active,setActive] = useState<Active|null>(initial.active)
  const [theme,setTheme] = useState<'light'|'dark'>(initial.theme)
  const [goal,setGoal] = useState(initial.goal ?? '4')
  const [appFont, setAppFont] = useState<AppFont>(initial.appFont ?? 'inter')
  const [clockFont, setClockFont] = useState<ClockFont>(initial.clockFont ?? 'inter')
  const [clockStyle, setClockStyle] = useState<ClockStyle>(initial.clockStyle ?? 'clean')
  const [sidebarMode, setSidebarMode] = useState<SidebarMode>(initial.sidebarMode ?? 'expanded')
  const [dayStartHour, setDayStartHour] = useState<number>(initial.dayStartHour ?? 0)
  const [weekStartsOn, setWeekStartsOn] = useState<WeekStartPreference>(initial.weekStartsOn ?? 'monday')
  const [sidebarMenuOpen, setSidebarMenuOpen] = useState(false)
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [isImmersive, setIsImmersive] = useState(false)
  const [immersiveControlsVisible, setImmersiveControlsVisible] = useState(true)
  const controlsVisibleRef = useRef(true)
  const inactivityTimerRef = useRef<number | null>(null)
  const [page, setPage] = useState<Page>(() =>
    typeof window !== 'undefined'
      ? getInitialPageFromLocation(window.location.hash, window.location.search)
      : 'clock'
  )
  const pageRef = useRef<Page>(page)
  pageRef.current = page
  const pendingBackRef = useRef(false)
  const queuedAfterBackRef = useRef<Page | null>(null)
  const [now,setNow] = useState(Date.now())
  const [timerInput,setTimerInput] = useState('25')
  const [clockMode,setClockMode] = useState<'stopwatch'|'timer'|'focus'>(
    initial.activeFocus ? 'focus' : initial.active?.mode === 'timer' ? 'timer' : 'stopwatch'
  )
  const [focusConfig, setFocusConfig] = useState<FocusSessionConfig>(initial.focusConfig ?? DEFAULT_FOCUS_CONFIG)
  const [focusPrefs, setFocusPrefs] = useState<FocusPreferences>(initial.focusPreferences ?? DEFAULT_FOCUS_PREFERENCES)
  const [activeFocus, setActiveFocus] = useState<FocusSessionState | null>(initial.activeFocus ?? null)
  const [customExtendOpen, setCustomExtendOpen] = useState(false)
  const [customExtendInput, setCustomExtendInput] = useState('')
  const [customExtendError, setCustomExtendError] = useState<string | null>(null)
  const [allocationMinimizedId, setAllocationMinimizedId] = useState<string | null>(null)
  const [rememberAllocationChoice, setRememberAllocationChoice] = useState(false)
  const [toast, setToast] = useState<ChronoToast | null>(null)
  const toastTimerRef = useRef<number | null>(null)
  const [whatsNewOpen, setWhatsNewOpen] = useState<boolean>(() => {
    try {
      return typeof window !== 'undefined' && window.localStorage.getItem(RELEASE_SUMMARY_KEY) !== '1'
    } catch {
      return false
    }
  })
  const [whatsNewPaused, setWhatsNewPaused] = useState(false)
  const [thresholdCustomMode, setThresholdCustomMode] = useState<boolean>(
    () => !(EXTENSION_THRESHOLD_PRESETS as readonly number[]).includes(
      (initial.focusPreferences ?? DEFAULT_FOCUS_PREFERENCES).extensionThresholdMinutes
    )
  )
  const [thresholdCustomInput, setThresholdCustomInput] = useState<string>(
    () => String((initial.focusPreferences ?? DEFAULT_FOCUS_PREFERENCES).extensionThresholdMinutes)
  )
  const [thresholdError, setThresholdError] = useState<string | null>(null)
  const [focusReminderInput, setFocusReminderInput] = useState<string>(
    () => String(Math.max(1, Math.round((initial.focusPreferences ?? DEFAULT_FOCUS_PREFERENCES).focusReminder.offsetSeconds / 60)))
  )
  const [breakReminderInput, setBreakReminderInput] = useState<string>(
    () => String(Math.max(1, Math.round((initial.focusPreferences ?? DEFAULT_FOCUS_PREFERENCES).breakReminder.offsetSeconds / 60)))
  )
  const savedIntervalIdsRef = useRef<Set<string>>(new Set(initial.sessions.map(s => s.id)))
  const firedReminderPhaseIdsRef = useRef<Set<string>>(new Set())
  const lastExtensionSubmitRef = useRef<{ key: string; at: number } | null>(null)
  const transitionGuardRef = useRef<boolean>(false)
  const [selectedCategory,setSelectedCategory] = useState('')
  const [selectedSub,setSelectedSub] = useState('')
  const [assignOpen,setAssignOpen] = useState(false)
  const [pendingSessionId,setPendingSessionId] = useState<string|null>(null)
  const [pendingNotes,setPendingNotes] = useState('')
  const [completedTimer,setCompletedTimer] = useState<{duration:number;finishedAt:number;sessionId:string;extendedDuration?:number}|null>(null)
  const completedTimerRef = useRef(completedTimer)
  useEffect(()=>{ completedTimerRef.current = completedTimer },[completedTimer])
  const wakeLockRef = useRef<WakeLockSentinel | null>(null)
  const sidebarMenuRef = useRef<HTMLDivElement | null>(null)
  const [manualOpen,setManualOpen] = useState(false)
  const [manualDate,setManualDate] = useState(dateKey(Date.now()))
  const [manualStart,setManualStart] = useState('09:00')
  const [manualEnd,setManualEnd] = useState('10:00')
  const [manualCat,setManualCat] = useState('')
  const [manualSub,setManualSub] = useState('')
  const [manualNotes,setManualNotes] = useState('')
  const [month,setMonth] = useState(new Date())
  const [filter,setFilter] = useState('all')
  const [newCategory,setNewCategory] = useState('')
  const [newSub,setNewSub] = useState('')
  const [showMigration,setShowMigration] = useState(false)
  const [migrationDismissed,setMigrationDismissed] = useState(false)
  const [localModeOverride,setLocalModeOverride] = useState(false)

  const [pipOpen, setPipOpen] = useState(false)
  const pipRef = useRef<Window | null>(null)
  const pipCleanupRef = useRef<(() => void) | null>(null)
  const pipUpdateRef = useRef<(() => void) | null>(null)
  const pipLastSyncTickRef = useRef<number>(0)
  const pipSnapshotInputRef = useRef<MiniClockInput>({
    clockMode,
    active,
    completedTimer,
    activeFocus,
    focusConfig,
    timerInput,
  })
  const pipAppearanceRef = useRef<{
    theme: 'light' | 'dark'
    clockFont: ClockFont
    clockStyle: ClockStyle
  }>({
    theme,
    clockFont,
    clockStyle,
  })
  const pipActionHandlerRef = useRef<(kind: MiniClockActionKind) => void>(() => {})

  // ── Cloud sync ─────────────────────────────────────────────────────────────
  const mountedPrefsRef = useRef(false)
  const prevUserIdRef = useRef<string | undefined>(user?.id)
  const prevPrefsRef = useRef<AppPreferences>({
    theme,
    dailyGoalHours: Math.max(1, Number(goal) || 4),
    dayStartHour,
    weekStartsOn,
    focusSettings: focusPrefs,
  })
  const skipCloudPrefsRef = useRef<AppPreferences | null>(null)

  const handleCloudData = useCallback((
    cloudSessions: AppSession[],
    cloudCategories: AppCategory[],
    prefs: AppPreferences | null
  ) => {
    // Safe merge: Never wipe local data if cloud returns empty on a fresh account
    setSessions(prev => {
      if (cloudSessions.length === 0 && prev.some(s => !s.cloudId)) return prev
      const cloudLocalIds = new Set(cloudSessions.map(s => s.id))
      const unsynced = prev.filter(s => !cloudLocalIds.has(s.id))
      const merged = [...cloudSessions, ...unsynced] as Session[]
      merged.forEach(s => savedIntervalIdsRef.current.add(s.id))
      return merged
    })

    setCategories(prev => {
      if (cloudCategories.length === 0 && prev.some(c => !c.cloudId)) return prev
      const cloudLocalIds = new Set(cloudCategories.map(c => c.id))
      const unsynced = prev.filter(c => !cloudLocalIds.has(c.id))
      return [...cloudCategories, ...unsynced] as Category[]
    })

    if (prefs) {
      const normalizedFocus = prefs.focusSettings
        ? normalizeFocusPreferences(prefs.focusSettings)
        : undefined
      const normalizedPrefs: AppPreferences = {
        theme: prefs.theme,
        dailyGoalHours: Math.max(1, Number(prefs.dailyGoalHours) || 4),
        dayStartHour: typeof prefs.dayStartHour === 'number' ? prefs.dayStartHour : 0,
        weekStartsOn: prefs.weekStartsOn === 'sunday' ? 'sunday' : 'monday',
        ...(normalizedFocus ? { focusSettings: normalizedFocus } : {}),
      }
      skipCloudPrefsRef.current = normalizedPrefs
      setTheme(normalizedPrefs.theme)
      setGoal(String(normalizedPrefs.dailyGoalHours))
      if (typeof prefs.dayStartHour === 'number') {
        setDayStartHour(prefs.dayStartHour)
      }
      if (prefs.weekStartsOn) {
        setWeekStartsOn(prefs.weekStartsOn)
      }
      if (normalizedFocus) {
        setFocusPrefs(normalizedFocus)
        setThresholdCustomMode(!(EXTENSION_THRESHOLD_PRESETS as readonly number[]).includes(normalizedFocus.extensionThresholdMinutes))
        setThresholdCustomInput(String(normalizedFocus.extensionThresholdMinutes))
        setFocusReminderInput(String(Math.max(1, Math.round(normalizedFocus.focusReminder.offsetSeconds / 60))))
        setBreakReminderInput(String(Math.max(1, Math.round(normalizedFocus.breakReminder.offsetSeconds / 60))))
      }
    }
  }, [])

  const {
    status: syncStatus,
    errorMessage: syncError,
    lastSynced,
    pendingCount: syncPendingCount,
    pushSession,
    pushCategory,
    pushCategoryDelete,
    pushSessionDelete,
    pushPreferences,
  } = useSync(user, handleCloudData)

  // Prompt for migration on first sign-in if local data exists
  useEffect(() => {
    if (user && !migrationDismissed && hasMigratableData()) {
      setShowMigration(true)
    }
  }, [user, migrationDismissed])

  // ── Local persistence & timer ticking (with background Web Worker) ────────
  const isRunning =
    (active !== null && active.status === 'running') ||
    completedTimer !== null ||
    (activeFocus !== null && activeFocus.status === 'running');

  useEffect(() => {
    let worker: Worker | null = null
    let blobUrl: string | null = null
    try {
      const workerScript = `
        let timer = null;
        self.onmessage = function(e) {
          if (e.data === 'start') {
            if (!timer) {
              timer = setInterval(function() {
                self.postMessage('tick');
              }, 1000);
            }
          } else if (e.data === 'stop') {
            if (timer) {
              clearInterval(timer);
              timer = null;
            }
          }
        };
      `
      const blob = new Blob([workerScript], { type: 'application/javascript' })
      blobUrl = URL.createObjectURL(blob)
      worker = new Worker(blobUrl)
      worker.onmessage = () => {
        setNow(Date.now())
      }
      if (isRunning) {
        worker.postMessage('start')
      }
    } catch {
      // Fallback if Web Workers are restricted in environment
    }

    // Only tick rapidly (500ms) when a timer is actually running or in overtime.
    // When idle or paused, tick once every 30s to keep midnight date rolling without burning CPU.
    const intervalMs = isRunning ? 500 : 30000;
    const id = window.setInterval(() => setNow(Date.now()), intervalMs)

    return () => {
      clearInterval(id)
      if (worker) {
        worker.postMessage('stop')
        worker.terminate()
      }
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl)
      }
    }
  }, [isRunning])

  // Install global user-gesture listeners for Web Audio autoplay compliance
  useEffect(() => {
    return installAudioGestureListeners()
  }, [])

  // Immediately refresh timestamp when returning from background tab or device sleep
  useEffect(() => {
    const syncNow = () => setNow(Date.now())
    const onVis = () => {
      if (document.visibilityState === 'visible') syncNow()
    }
    window.addEventListener('focus', syncNow)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.removeEventListener('focus', syncNow)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])

  const showToast = useCallback((next: Omit<ChronoToast, 'id'>, durationMs = 6000) => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
    const id = `toast_${Date.now()}_${uid()}`
    setToast({ id, ...next })
    toastTimerRef.current = window.setTimeout(() => {
      setToast(curr => (curr?.id === id ? null : curr))
      toastTimerRef.current = null
    }, durationMs)
  }, [])

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
    setToast(null)
  }, [])

  const dismissWhatsNew = useCallback(() => {
    setWhatsNewOpen(false)
    try {
      window.localStorage.setItem(RELEASE_SUMMARY_KEY, '1')
    } catch { /* ignore storage quota errors */ }
  }, [])

  useEffect(() => {
    if (!whatsNewOpen || whatsNewPaused || isImmersive || (isConfigured && !localModeOverride && !user)) {
      return
    }
    let timerId: number | null = null
    const scheduleHide = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId)
        timerId = null
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        timerId = window.setTimeout(() => {
          dismissWhatsNew()
        }, 25000)
      }
    }
    scheduleHide()
    document.addEventListener('visibilitychange', scheduleHide)
    return () => {
      if (timerId !== null) window.clearTimeout(timerId)
      document.removeEventListener('visibilitychange', scheduleHide)
    }
  }, [whatsNewOpen, whatsNewPaused, isImmersive, isConfigured, localModeOverride, user, dismissWhatsNew])

  useEffect(() => {
    try {
      localStorage.setItem(STORE,JSON.stringify({
        sessions,
        categories,
        active,
        theme,
        goal,
        appFont,
        clockFont,
        clockStyle,
        sidebarMode,
        dayStartHour,
        weekStartsOn,
        activeFocus,
        focusConfig,
        focusPreferences: focusPrefs,
      }))
    } catch {
      showToast({
        title: 'Local storage warning',
        message: 'Unable to persist local state changes. Please free browser storage space.',
        tone: 'warning',
      })
    }
  },[sessions,categories,active,theme,goal,appFont,clockFont,clockStyle,sidebarMode,dayStartHour,weekStartsOn,activeFocus,focusConfig,focusPrefs,showToast])

  useEffect(() => {
    document.documentElement.dataset.theme = theme
  },[theme])

  useEffect(() => {
    document.documentElement.dataset.appFont = appFont
  },[appFont])

  useEffect(() => {
    document.documentElement.dataset.clockFont = clockFont
  },[clockFont])

  useEffect(() => {
    document.documentElement.dataset.clockStyle = clockStyle
  },[clockStyle])

  // ── Tab Closing Protection (Warn beforeunload when tracking is actively running) ──
  useEffect(() => {
    const isTrackingRunning =
      (active !== null && active.status === 'running') ||
      (activeFocus !== null && activeFocus.status === 'running')
    if (!isTrackingRunning) return

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
      return ''
    }

    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [active?.status, activeFocus?.status])

  // Timestamp-based elapsed calculation (never counts paused time)
  const elapsed = useMemo(()=>{
    if(!active) return 0
    if(active.mode==='stopwatch') {
      return active.elapsed + (active.status==='running' && active.startedAt ? (now-active.startedAt)/1000 : 0)
    }
    const remaining = active.status==='running' && active.startedAt
      ? active.duration - active.elapsed - (now-active.startedAt)/1000
      : active.duration - active.elapsed
    return Math.max(0,remaining)
  },[active,now])

  useEffect(() => {
    pipSnapshotInputRef.current = {
      clockMode,
      active,
      completedTimer,
      activeFocus,
      focusConfig,
      timerInput,
    }
    pipAppearanceRef.current = {
      theme,
      clockFont,
      clockStyle,
    }
    pipUpdateRef.current?.()
  }, [clockMode, active, completedTimer, activeFocus, focusConfig, timerInput, theme, clockFont, clockStyle])

  const todayKey = getTrackingDateKey(now, dayStartHour);
  const todayRange = useMemo(() => {
    return getDayBoundaryRange(getTrackingDate(now, dayStartHour), dayStartHour);
  }, [now, dayStartHour]);

  const totalToday = useMemo(() => {
    // Only focus sessions and non-break sessions count as study time!
    const past = sessions
      .filter(s => !isSessionBreak(s, categories))
      .reduce((acc, s) => acc + getSessionDayOverlap(s, todayRange.start, todayRange.end), 0);
    let curr = (active && active.startedAt)
      ? getSessionDayOverlap(
          {
            start: active.startedAt,
            end: now,
            duration: active.mode === 'stopwatch' ? elapsed : active.duration - elapsed
          },
          todayRange.start,
          todayRange.end
        )
      : (active && !active.startedAt)
        ? (active.mode === 'stopwatch' ? elapsed : active.duration - elapsed)
        : 0;

    // Active focus session contributes to study time only during focus phase
    if (activeFocus && activeFocus.currentPhase === 'focus') {
      let focusElapsed = activeFocus.phaseElapsed;
      if (activeFocus.status === 'running' && activeFocus.phaseStartedAt) {
        focusElapsed += Math.max(0, (now - activeFocus.phaseStartedAt) / 1000);
      }
      focusElapsed = Math.min(activeFocus.phaseDuration, focusElapsed);
      if (activeFocus.phaseStartedAt) {
        const focusStart = activeFocus.phaseStartedAt - (activeFocus.phaseElapsed * 1000);
        curr += getSessionDayOverlap(
          {
            start: focusStart,
            end: now,
            duration: focusElapsed,
          },
          todayRange.start,
          todayRange.end
        );
      } else {
        curr += focusElapsed;
      }
    }

    return past + curr;
  }, [sessions, categories, active, elapsed, activeFocus, now, todayRange]);

  const todaySessions = useMemo(() => {
    return sessions
      .filter(s => getSessionDayOverlap(s, todayRange.start, todayRange.end) > 0)
      .sort((a, b) => b.start - a.start);
  }, [sessions, todayRange]);

  const sessionsWithLive = useMemo<InsightsSessionInput[]>(() => {
    const list: InsightsSessionInput[] = [...sessions]
    if (active && active.status === 'running' && active.startedAt && now > active.startedAt) {
      list.push({
        start: active.startedAt,
        end: now,
        duration: Math.max(0, (now - active.startedAt) / 1000),
        source: active.mode,
        category: active.category,
        subcategory: active.subcategory,
        notes: active.notes,
      })
    }
    if (
      activeFocus &&
      activeFocus.currentPhase === 'focus' &&
      activeFocus.status === 'running' &&
      activeFocus.phaseStartedAt &&
      now > activeFocus.phaseStartedAt
    ) {
      const maxRemainingAfterElapsed = Math.max(0, activeFocus.phaseDuration - activeFocus.phaseElapsed)
      list.push({
        start: activeFocus.phaseStartedAt,
        end: now,
        duration: Math.min(maxRemainingAfterElapsed, Math.max(0, (now - activeFocus.phaseStartedAt) / 1000)),
        source: 'focus',
        category: selectedCategory,
        subcategory: selectedSub,
      })
    }
    return list
  }, [sessions, active, activeFocus, now, selectedCategory, selectedSub])

  // ── Clock-rooted Browser History / Back Button Navigation ──────────────────
  useEffect(() => {
    if (typeof window === 'undefined') return
    const baseUrl = window.location.pathname + window.location.search
    syncInitialHistoryEntry(
      window.history,
      pageRef.current,
      baseUrl,
      window.location.hash,
      window.location.search
    )

    const handlePopState = (e: PopStateEvent) => {
      if (isOAuthCallbackUrl(window.location.hash, window.location.search)) return
      const statePage = (e.state as { chronoPage?: unknown } | null)?.chronoPage
      const target: Page = isValidAppPage(statePage)
        ? statePage
        : pageFromHash(window.location.hash)

      if (pendingBackRef.current) {
        pendingBackRef.current = false
        const queued = queuedAfterBackRef.current
        queuedAfterBackRef.current = null
        if (queued && queued !== 'clock') {
          const nextUrl = `${window.location.pathname + window.location.search}${PAGE_HASHES[queued]}`
          window.history.pushState({ chronoPage: queued }, '', nextUrl)
          setPage(queued)
          setMobileNavOpen(false)
          return
        }
      }

      setPage(target)
      setMobileNavOpen(false)
    }

    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [])

  const navigateTo = useCallback((nextPage: Page) => {
    setMobileNavOpen(false)
    if (typeof window === 'undefined') {
      setPage(nextPage)
      return
    }

    if (pendingBackRef.current) {
      queuedAfterBackRef.current = nextPage
      setPage(nextPage)
      return
    }

    const baseUrl = window.location.pathname + window.location.search
    const historyPage = (window.history.state as { chronoPage?: unknown } | null)?.chronoPage
    const plan = planPageHistoryTransition(pageRef.current, nextPage, historyPage, baseUrl)

    if (plan.action === 'none') return
    if (plan.action === 'push') {
      window.history.pushState({ chronoPage: plan.page }, '', plan.url)
      setPage(plan.page)
    } else if (plan.action === 'replace') {
      window.history.replaceState({ chronoPage: plan.page }, '', plan.url)
      setPage(plan.page)
    } else if (plan.action === 'back_to_clock') {
      pendingBackRef.current = true
      queuedAfterBackRef.current = null
      setPage('clock')
      window.history.back()
    }
  }, [])
  const currentCategory = categories.find(c=>c.id===selectedCategory)

  // ── Category management ────────────────────────────────────────────────────
  const handleAddCategory = (name: string): string => {
    const trimmed = name.trim()
    if (!trimmed) return ''
    const newId = uid()
    const newCat: Category = {
      id: newId,
      name: trimmed,
      color: ['#557FEA', '#8174E8', '#6AA9B8', '#8892A4'][categories.length % 4],
      subs: []
    }
    const updated = [...categories, newCat]
    setCategories(updated)
    if (user) {
      pushCategory(newCat, updated.length - 1).then(cloudId => {
        if (cloudId) {
          setCategories(prev => prev.map(c => (c.id === newCat.id && !c.cloudId ? { ...c, cloudId } : c)))
        }
      })
    }
    return newId
  }

  const handleAddSubcategory = (catId: string, subName: string) => {
    const trimmed = subName.trim()
    if (!trimmed || !catId) return
    const idx = categories.findIndex(c => c.id === catId)
    const existingCat = idx >= 0 ? categories[idx] : undefined
    const updatedCat = existingCat && !existingCat.subs.includes(trimmed)
      ? { ...existingCat, subs: [...existingCat.subs, trimmed] }
      : null

    setCategories(prev => prev.map(c => {
      if (c.id !== catId) return c
      if (c.subs.includes(trimmed)) return c
      return { ...c, subs: [...c.subs, trimmed] }
    }))

    if (user && updatedCat) {
      pushCategory(updatedCat, idx).then(cloudId => {
        if (cloudId) {
          setCategories(prev => prev.map(c => (c.id === updatedCat.id && !c.cloudId ? { ...c, cloudId } : c)))
        }
      })
    }
    if (selectedCategory === catId) setSelectedSub(trimmed)
    if (manualCat === catId) setManualSub(trimmed)
  }

  // ── Session management ─────────────────────────────────────────────────────
  const saveSession = useCallback((data:{id?:string;start:number;end:number;duration:number;source:'stopwatch'|'timer'|'manual'|'focus'|'break';category:string;subcategory:string;notes?:string;parentSessionId?:string;focusMetadata?:FocusIntervalMetadata}): Session | null =>{
    if(data.duration<1) return null
    const targetId = data.id || uid()
    if (savedIntervalIdsRef.current.has(targetId)) {
      return null
    }
    savedIntervalIdsRef.current.add(targetId)
    const { id: _ignoredId, ...rest } = data
    const session: Session = {id:targetId,...rest}
    setSessions(prev=> prev.some(s => s.id === session.id) ? prev : [session,...prev])
    if (user) {
      pushSession(session).then(cloudId => {
        if (cloudId) {
          setSessions(prev => prev.map(s => (s.id === session.id && !s.cloudId ? { ...s, cloudId } : s)))
        }
      })
    }
    return session
  },[user, pushSession])

  const finishActive = useCallback((a:Active, end=Date.now())=>{
    const delta=a.startedAt ? (end-a.startedAt)/1000 : 0
    const duration=a.mode==='stopwatch' ? a.elapsed+delta : Math.min(a.duration,a.elapsed+delta)
    const start=end-duration*1000
    const hasTimerExtension = a.mode === 'timer' && (a.extendedDuration ?? 0) > 0
    const completedPlanned = a.mode === 'timer' && duration + 1 >= a.duration
    const payload={
      start,
      end,
      duration,
      source:a.mode,
      category:a.category || '',
      subcategory:a.subcategory || '',
      notes:a.notes,
      ...(hasTimerExtension ? {
        focusMetadata: buildTimerExtensionMetadata(a, duration, completedPlanned),
      } : {}),
    }

    // Always immediately persist the session so completed time is NEVER lost
    const saved = saveSession(payload)

    if(!a.category && !a.subcategory && saved) {
      setPendingSessionId(saved.id)
      setPendingNotes(a.notes || '')
      setAssignOpen(true)
    }

    if(a.mode==='timer') {
      setCompletedTimer({
        duration: a.duration,
        finishedAt: end,
        sessionId: saved?.id || '',
        extendedDuration: a.extendedDuration,
      })
      playTimerChime()
    }

    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setActive(null)
  },[saveSession])

  useEffect(()=>{
    if(active?.mode==='timer' && active.status==='running' && elapsed<=0) finishActive(active,now)
  },[active,elapsed,finishActive,now])

  useEffect(()=>{
    if (activeFocus && activeFocus.status !== 'completed' && activeFocus.status !== 'cancelled') {
      const remaining = getPhaseRemainingTime(activeFocus, now)
      const phaseLabel = activeFocus.currentPhase === 'focus' ? 'Focus' : 'Break'
      document.title = `${fmt(remaining)} · ${phaseLabel} (${activeFocus.currentCycle}/${activeFocus.config.totalCycles})`
    } else if (active) {
      document.title = fmt(elapsed)
    } else if (completedTimer) {
      const overtimeSec = Math.max(0, Math.floor((now - completedTimer.finishedAt) / 1000))
      const mins = Math.max(1, Math.round(completedTimer.duration / 60))
      const negTime = `-${fmt(overtimeSec)}`
      document.title = `⏰ ${negTime} · ${mins} min timer over`
    } else {
      document.title = 'Chrono'
    }
  },[active, elapsed, completedTimer, activeFocus, now])

  // ── Preferences sync ───────────────────────────────────────────────────────
  useEffect(() => {
    const currentPrefs: AppPreferences = {
      theme,
      dailyGoalHours: Math.max(1, Number(goal) || 4),
      dayStartHour,
      weekStartsOn,
      focusSettings: focusPrefs,
    }
    const prefsMatch = (a: AppPreferences | null, b: AppPreferences) =>
      Boolean(a) &&
      a!.theme === b.theme &&
      a!.dailyGoalHours === b.dailyGoalHours &&
      a!.dayStartHour === b.dayStartHour &&
      a!.weekStartsOn === b.weekStartsOn &&
      areFocusPreferencesEqual(a!.focusSettings, b.focusSettings)

    if (!mountedPrefsRef.current) {
      mountedPrefsRef.current = true
      prevUserIdRef.current = user?.id
      prevPrefsRef.current = currentPrefs
      return
    }

    if (prevUserIdRef.current !== user?.id) {
      prevUserIdRef.current = user?.id
      prevPrefsRef.current = currentPrefs
      return
    }

    if (skipCloudPrefsRef.current) {
      const matched = prefsMatch(skipCloudPrefsRef.current, currentPrefs)
      skipCloudPrefsRef.current = null
      if (matched) {
        prevPrefsRef.current = currentPrefs
        return
      }
    }

    if (!user) {
      prevPrefsRef.current = currentPrefs
      return
    }

    if (!prefsMatch(prevPrefsRef.current, currentPrefs)) {
      prevPrefsRef.current = currentPrefs
      pushPreferences(currentPrefs)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme, goal, dayStartHour, weekStartsOn, focusPrefs, user])

  // ── Timer controls ─────────────────────────────────────────────────────────
  const startStopwatch = () => {
    const timestamp = Date.now()
    setNow(timestamp)
    setCompletedTimer(null)
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setClockMode('stopwatch')
    setActive({mode:'stopwatch',status:'running',startedAt:timestamp,elapsed:0,duration:0,category:selectedCategory,subcategory:selectedSub})
  }
  const startTimer = () => {
    markAudioUserInteraction()
    const timestamp = Date.now()
    setNow(timestamp)
    setCompletedTimer(null)
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setClockMode('timer')
    const seconds=Math.max(1,Math.round(Number(timerInput)*60))
    setActive({
      id: `tmr_${timestamp}_${uid()}`,
      mode:'timer',
      status:'running',
      startedAt:timestamp,
      elapsed:0,
      duration:seconds,
      baseDuration:seconds,
      extendedDuration:0,
      extensionHistory:[],
      category:selectedCategory,
      subcategory:selectedSub,
    })
  }
  const pause = () => { if(!active) return; const timestamp=Date.now(); setNow(timestamp); const delta=active.startedAt ? (timestamp-active.startedAt)/1000 : 0; setActive({...active,status:'paused',startedAt:null,elapsed:active.elapsed+delta}) }
  const resume = () => { if(active) { const timestamp=Date.now(); setNow(timestamp); setActive({...active,status:'running',startedAt:timestamp}) } }
  const stop = () => { if(!active) return; const timestamp=Date.now(); setNow(timestamp); const delta=active.status==='running' && active.startedAt ? (timestamp-active.startedAt)/1000 : 0; finishActive({...active,elapsed:active.elapsed+delta,startedAt:null},timestamp) }
  const reset = () => {
    setNow(Date.now())
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setActive(null)
    setCompletedTimer(null)
  }

  // ── Focus Session controls & state machine ──────────────────────────────────
  const notifyPhase = useCallback((title: string, body: string) => {
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(title, {
          body,
          icon: '/favicon-32x32.png',
        })
      } catch {}
    }
  }, [])

  const persistCompletedFocusInterval = useCallback((int: FocusIntervalRecord, session: FocusSessionState) => {
    if (int.duration < 1) return null
    const isFocus = int.phase === 'focus'
    const extNote = int.extendedDuration && int.extendedDuration > 0
      ? ` · +${Math.round(int.extendedDuration / 60)}m extended`
      : ''
    const earlyNote = int.endedEarly ? ' · Ended early' : ''
    // Note: Keep 'break' word strictly out of focus notes because isSessionBreak() checks notes text
    const notes = isFocus
      ? `Focus cycle ${int.cycle}/${session.config.totalCycles}${extNote}${earlyNote}`
      : `${int.phase === 'long_break' ? 'Long' : 'Short'} break (Cycle ${int.cycle})${extNote}${earlyNote}`

    return saveSession({
      id: int.id,
      start: int.startTime,
      end: int.endTime,
      duration: int.duration,
      source: isFocus ? 'focus' : 'break',
      category: session.category || selectedCategory,
      subcategory: isFocus
        ? (session.subcategory || selectedSub)
        : `${int.phase === 'long_break' ? 'Long' : 'Short'} break`,
      notes,
      parentSessionId: session.id,
      focusMetadata: buildIntervalMetadata(int, session),
    })
  }, [saveSession, selectedCategory, selectedSub])

  const startFocus = () => {
    markAudioUserInteraction()
    const timestamp = Date.now()
    setCompletedTimer(null)
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setAllocationMinimizedId(null)
    setRememberAllocationChoice(false)
    const newSession = createFocusSession(focusConfig, selectedCategory, selectedSub)
    const running = startFocusSession(newSession, timestamp)
    setActiveFocus(running)
    setClockMode('focus')
    setNow(timestamp)
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {})
    }
  }

  const pauseFocus = () => {
    if (!activeFocus || activeFocus.status !== 'running') return
    const timestamp = Date.now()
    setNow(timestamp)
    setActiveFocus(pauseFocusSession(activeFocus, timestamp))
  }

  const resumeFocus = () => {
    markAudioUserInteraction()
    if (!activeFocus || activeFocus.status !== 'paused') return
    const timestamp = Date.now()
    setNow(timestamp)
    setActiveFocus(resumeFocusSession(activeFocus, timestamp))
  }

  const resetCustomExtendUi = () => {
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
  }

  const handleExtendPhase = (minutesInput: unknown): boolean => {
    markAudioUserInteraction()
    const isTimerTarget = clockMode === 'timer' && active?.mode === 'timer'
    const isFocusTarget = clockMode === 'focus' && activeFocus !== null
    if (!isTimerTarget && !isFocusTarget) return false

    const timestamp = Date.now()
    const targetKey = isTimerTarget
      ? (active!.id || 'timer')
      : (activeFocus!.currentPhaseId || activeFocus!.id)
    const key = `${targetKey}:${String(minutesInput).trim()}`

    if (
      lastExtensionSubmitRef.current &&
      lastExtensionSubmitRef.current.key === key &&
      timestamp - lastExtensionSubmitRef.current.at < 600
    ) {
      return false
    }

    const reportFailure = (duplicate: boolean | undefined, errorMsg: string) => {
      if (duplicate) return
      if (customExtendOpen) {
        setCustomExtendError(errorMsg)
      } else {
        showToast({ title: 'Extension unavailable', message: errorMsg, tone: 'warning' }, 4000)
      }
    }

    let event: ReturnType<typeof extendActiveCountdownTimer>['event']
    let toastTitle = ''
    let toastTone: ChronoToast['tone'] = 'focus'

    if (isTimerTarget) {
      const res = extendActiveCountdownTimer(active, minutesInput, timestamp, {
        dedupeWindowMs: 600,
      })
      if (!res.ok || !res.event) {
        reportFailure(res.duplicate, res.error || 'Unable to extend active timer.')
        return false
      }
      setActive(res.timer)
      event = res.event
      toastTitle = 'Timer extended'
      toastTone = 'focus'
    } else {
      const res = extendActiveFocusPhase(activeFocus, minutesInput, timestamp, {
        dedupeWindowMs: 600,
        reminderPrefs: focusPrefs,
      })
      if (!res.ok || !res.event) {
        reportFailure(res.duplicate, res.error || 'Unable to extend active phase.')
        return false
      }
      setActiveFocus(res.session)
      event = res.event
      toastTitle = res.session.currentPhase === 'focus'
        ? 'Focus extended'
        : res.session.currentPhase === 'long_break'
        ? 'Long break extended'
        : 'Short break extended'
      toastTone = res.session.currentPhase === 'focus' ? 'focus' : 'break'
    }

    lastExtensionSubmitRef.current = { key, at: timestamp }
    setNow(timestamp)
    resetCustomExtendUi()

    const addedMins = Math.round(event.addedSeconds / 60)
    showToast({
      title: toastTitle,
      message: `Added +${addedMins} ${addedMins === 1 ? 'minute' : 'minutes'} · Ends at ${timeLabel(event.updatedPlannedEndAt)}`,
      tone: toastTone,
    }, 3500)
    return true
  }

  const handleTakeBreakNow = () => {
    markAudioUserInteraction()
    if (!activeFocus || activeFocus.currentPhase !== 'focus' || transitionGuardRef.current) return
    transitionGuardRef.current = true
    window.setTimeout(() => { transitionGuardRef.current = false }, 350)

    const timestamp = Date.now()
    const res = takeBreakNow(activeFocus, focusPrefs.unusedFocusPolicy, timestamp)
    if (!res.ok) {
      showToast({
        title: 'Cannot start break early',
        message: res.error || 'No break is scheduled after this focus block.',
        tone: 'warning',
      }, 4000)
      return
    }

    if (res.completedFocusInterval) {
      persistCompletedFocusInterval(res.completedFocusInterval, res.session)
    }

    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setAllocationMinimizedId(null)
    setRememberAllocationChoice(false)
    setActiveFocus(res.session)
    setNow(timestamp)

    if (res.allocationEvent?.reason === 'no_remaining_focus_blocks') {
      showToast({
        title: 'Break started',
        message: `No remaining focus blocks — ${durationLabel(res.allocationEvent.discardedSeconds)} unused focus time recorded as unallocated.`,
        tone: 'info',
      }, 5500)
    }
  }

  const handleResolveAllocation = (allocationId: string, action: UnusedFocusResolutionAction) => {
    if (!activeFocus) return
    const timestamp = Date.now()
    const res = resolvePendingAllocation(activeFocus, allocationId, action, timestamp)
    if (!res.ok || !res.allocationEvent) {
      if (res.duplicate) {
        setActiveFocus(res.session)
        return
      }
      showToast({
        title: 'Allocation unavailable',
        message: res.error || 'Could not apply unused focus time.',
        tone: 'warning',
      }, 4500)
      return
    }

    const event = res.allocationEvent
    setActiveFocus(res.session)
    setAllocationMinimizedId(null)
    setNow(timestamp)

    // Update saved focus interval record metadata (never modifying actual duration or timestamps)
    const matchingInt = res.session.intervals.find(int => int.id === event.sourceIntervalId)
    if (matchingInt) {
      const updatedMeta = buildIntervalMetadata(matchingInt, res.session)
      let updatedRecord: Session | null = null
      setSessions(prev => prev.map(s => {
        if (s.id !== event.sourceIntervalId) return s
        updatedRecord = { ...s, focusMetadata: updatedMeta }
        return updatedRecord
      }))
      if (user && updatedRecord) {
        pushSession(updatedRecord)
      }
    }

    if (rememberAllocationChoice) {
      setFocusPrefs(prev => ({ ...prev, unusedFocusPolicy: action }))
      setRememberAllocationChoice(false)
    }

    const unusedLabel = durationLabel(event.unusedSeconds)
    const summaryMsg = event.action === 'carry'
      ? `Carried ${unusedLabel} into Cycle ${event.targetCycles[0]?.cycle ?? ''} focus.`
      : event.action === 'distribute'
      ? `Distributed ${unusedLabel} across ${event.targetCycles.length} remaining focus ${event.targetCycles.length === 1 ? 'block' : 'blocks'}.`
      : `Recorded ${unusedLabel} unused planned time as discarded.`

    showToast({
      title: 'Unused focus time handled',
      message: summaryMsg,
      tone: 'info',
    }, 4500)
  }

  const skipActiveBreak = () => {
    markAudioUserInteraction()
    if (!activeFocus || activeFocus.currentPhase === 'focus' || transitionGuardRef.current) return
    transitionGuardRef.current = true
    window.setTimeout(() => { transitionGuardRef.current = false }, 350)

    const timestamp = Date.now()
    const skipped = skipBreak(activeFocus, timestamp)
    const lastInt = skipped.intervals[skipped.intervals.length - 1]
    if (lastInt && !lastInt.completed) {
      persistCompletedFocusInterval(lastInt, skipped)
    }
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setActiveFocus(skipped)
    setNow(timestamp)
  }

  const finishFocusSession = () => {
    if (!activeFocus) return
    const timestamp = Date.now()
    const { session: ended, finalInterval } = endFocusSession(activeFocus, timestamp, true)
    if (finalInterval) {
      persistCompletedFocusInterval(finalInterval, ended)
    }
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setAllocationMinimizedId(null)
    setActiveFocus(ended)
    setNow(timestamp)
  }

  const discardFocusSession = () => {
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setAllocationMinimizedId(null)
    setActiveFocus(null)
  }

  const resetFocusToSetup = () => {
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
    setAllocationMinimizedId(null)
    setActiveFocus(null)
  }

  const selectFocusPreset = (presetKey: FocusPreset) => {
    if (presetKey === 'custom') {
      setFocusConfig(prev => ({ ...prev, preset: 'custom' }))
      return
    }
    const p = FOCUS_PRESETS[presetKey]
    if (p) {
      setFocusConfig(prev => ({
        ...prev,
        preset: presetKey,
        focusDuration: p.focusDuration,
        shortBreakDuration: p.shortBreakDuration,
        longBreakDuration: p.longBreakDuration,
        totalCycles: p.totalCycles,
        longBreakEvery: p.longBreakEvery,
      }))
    }
  }

  const updateFocusMinutes = (field: 'focus' | 'shortBreak' | 'longBreak', minutes: number) => {
    const clamped = Math.max(1, Math.min(720, Math.round(Number(minutes) || 1)))
    setFocusConfig(prev => {
      const next = { ...prev, preset: 'custom' as FocusPreset }
      if (field === 'focus') next.focusDuration = clamped * 60
      else if (field === 'shortBreak') next.shortBreakDuration = clamped * 60
      else if (field === 'longBreak') next.longBreakDuration = clamped * 60
      return next
    })
  }

  const updateFocusCycles = (field: 'cycles' | 'longBreakEvery', val: number) => {
    const clamped = Math.max(1, Math.min(24, Math.round(Number(val) || 1)))
    setFocusConfig(prev => {
      const next = { ...prev, preset: 'custom' as FocusPreset }
      if (field === 'cycles') next.totalCycles = clamped
      else if (field === 'longBreakEvery') next.longBreakEvery = clamped
      return next
    })
  }

  const focusEstimate = useMemo(() => {
    return calculateEstimatedSessionDuration(focusConfig)
  }, [focusConfig])

  // ── Focus Session background ticker, recovery, transitions & reminders ─────
  useEffect(() => {
    if (!activeFocus || activeFocus.status !== 'running') return
    const result = advanceFocusSession(activeFocus, now)

    if (result.completedIntervals.length > 0) {
      result.completedIntervals.forEach(int => {
        persistCompletedFocusInterval(int, result.session)
      })

      const lastCompleted = result.completedIntervals[result.completedIntervals.length - 1]
      const isRecentCompletion = now - lastCompleted.endTime <= 15_000

      if (isRecentCompletion && activeFocus.config.soundEnabled) {
        playTimerChime()
      }

      if (isRecentCompletion) {
        if (result.sessionFinished) {
          notifyPhase(
            'Focus Session Completed!',
            `You completed all ${activeFocus.config.totalCycles} focus cycles.`
          )
        } else if (result.phaseTransitioned) {
          const nextLabel = result.phaseTransitioned.toPhase === 'focus'
            ? `Focus Cycle ${result.session.currentCycle}`
            : result.phaseTransitioned.toPhase === 'long_break'
            ? 'Long Break'
            : 'Short Break'
          notifyPhase(
            'Phase Completed',
            `Time for ${nextLabel}!`
          )
        }
      }

      setCustomExtendOpen(false)
      setCustomExtendError(null)
      setActiveFocus(result.session)
      return
    }

    // Evaluate transition reminder ONLY on the currently active non-expired phase
    const evalRes = evaluatePhaseReminder(activeFocus, focusPrefs, now)
    if (evalRes.shouldFire && evalRes.phaseId && !firedReminderPhaseIdsRef.current.has(evalRes.phaseId)) {
      firedReminderPhaseIdsRef.current.add(evalRes.phaseId)
      setActiveFocus(prev => (prev ? markPhaseReminderFired(prev, evalRes.phaseId!, now) : prev))
      if (evalRes.title && evalRes.message) {
        showToast({
          title: evalRes.title,
          message: evalRes.message,
          tone: activeFocus.currentPhase === 'focus' ? 'focus' : 'break',
        }, 7000)
        notifyPhase(evalRes.title, evalRes.message)
      }
      if (evalRes.sound) {
        playChronoSound(evalRes.sound, {
          volume: evalRes.volume ?? 0.7,
          dedupeKey: evalRes.phaseId,
        })
      }
    }
  }, [now, activeFocus, focusPrefs, persistCompletedFocusInterval, notifyPhase, showToast])

  // Precision wake-up timeouts for upcoming transition reminders and exact phase end
  useEffect(() => {
    if (!activeFocus || activeFocus.status !== 'running') return
    const currentNow = Date.now()
    const evalRes = evaluatePhaseReminder(activeFocus, focusPrefs, currentNow)
    const remainingMs = Math.max(0, Math.round(getPhaseRemainingTime(activeFocus, currentNow) * 1000))

    const timers: number[] = []
    if (evalRes.reason === 'not_yet' && typeof evalRes.msUntilTrigger === 'number') {
      timers.push(window.setTimeout(() => setNow(Date.now()), Math.min(evalRes.msUntilTrigger + 25, 2_147_483_000)))
    }
    if (remainingMs > 0) {
      timers.push(window.setTimeout(() => setNow(Date.now()), Math.min(remainingMs + 25, 2_147_483_000)))
    }
    return () => {
      timers.forEach(id => window.clearTimeout(id))
    }
  }, [activeFocus, focusPrefs])

  // Precision wake-up timeout for Countdown Timer completion (re-arms automatically after extensions)
  useEffect(() => {
    if (!active || active.mode !== 'timer' || active.status !== 'running' || active.startedAt === null) return
    const currentNow = Date.now()
    const remaining = active.duration - active.elapsed - Math.max(0, (currentNow - active.startedAt) / 1000)
    const remainingMs = Math.max(0, Math.round(remaining * 1000))
    if (remainingMs <= 0) return
    const timeoutId = window.setTimeout(() => setNow(Date.now()), Math.min(remainingMs + 25, 2_147_483_000))
    return () => window.clearTimeout(timeoutId)
  }, [active])

  const closeAssignModal = () => {
    setPendingSessionId(null)
    setPendingNotes('')
    setAssignOpen(false)
    setSelectedCategory('')
    setSelectedSub('')
    setCompletedTimer(null)
  }

  const savePending = () => {
    if (pendingSessionId) {
      const existing = sessions.find(s => s.id === pendingSessionId)
      const updated: Session | null = existing
        ? {
            ...existing,
            category: selectedCategory,
            subcategory: selectedSub,
            notes: pendingNotes.trim() || undefined,
          }
        : null
      setSessions(prev => prev.map(s => {
        if (s.id === pendingSessionId) {
          return {
            ...s,
            category: selectedCategory,
            subcategory: selectedSub,
            notes: pendingNotes.trim() || undefined,
          }
        }
        return s
      }))
      if (user && updated) {
        pushSession(updated).then(cloudId => {
          if (cloudId) {
            setSessions(prev => prev.map(s => (s.id === updated.id && !s.cloudId ? { ...s, cloudId } : s)))
          }
        })
      }
    }
    closeAssignModal()
  }

  // ── Immersive Fullscreen Mode & Screen Wake Lock ───────────────────────────
  const clearInactivityTimer = useCallback(() => {
    if (inactivityTimerRef.current !== null) {
      clearTimeout(inactivityTimerRef.current)
      inactivityTimerRef.current = null
    }
  }, [])

  const resetInactivityTimer = useCallback(() => {
    clearInactivityTimer()
    inactivityTimerRef.current = window.setTimeout(() => {
      controlsVisibleRef.current = false
      setImmersiveControlsVisible(false)
    }, 3000)
  }, [clearInactivityTimer])

  const revealControls = useCallback(() => {
    if (!controlsVisibleRef.current) {
      controlsVisibleRef.current = true
      setImmersiveControlsVisible(true)
    }
    resetInactivityTimer()
  }, [resetInactivityTimer])

  const hideControls = useCallback(() => {
    clearInactivityTimer()
    if (controlsVisibleRef.current) {
      controlsVisibleRef.current = false
      setImmersiveControlsVisible(false)
    }
  }, [clearInactivityTimer])

  const enterImmersive = async () => {
    setIsImmersive(true)
    controlsVisibleRef.current = true
    setImmersiveControlsVisible(true)
    resetInactivityTimer()
    try {
      if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen()
      }
    } catch {
      // CSS-based immersive fallback engages automatically via isImmersive
    }
  }

  const exitImmersive = () => {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {})
    }
    setIsImmersive(false)
    clearInactivityTimer()
    controlsVisibleRef.current = true
    setImmersiveControlsVisible(true)
  }

  // Auto-hiding controls in immersive mode (3s inactivity timer on mousemove / keydown)
  useEffect(() => {
    if (!isImmersive) {
      clearInactivityTimer()
      controlsVisibleRef.current = true
      setImmersiveControlsVisible(true)
      return
    }

    controlsVisibleRef.current = true
    setImmersiveControlsVisible(true)
    resetInactivityTimer()

    const handleUserActivity = () => {
      revealControls()
    }

    window.addEventListener('mousemove', handleUserActivity, { passive: true })
    window.addEventListener('keydown', handleUserActivity, { passive: true })

    return () => {
      window.removeEventListener('mousemove', handleUserActivity)
      window.removeEventListener('keydown', handleUserActivity)
      clearInactivityTimer()
    }
  }, [isImmersive, clearInactivityTimer, resetInactivityTimer, revealControls])

  // Synchronize React state with browser fullscreenchange events
  useEffect(() => {
    const handleFsChange = () => {
      const isBrowserFs = !!document.fullscreenElement
      if (!isBrowserFs && isImmersive) {
        setIsImmersive(false)
      }
    }
    document.addEventListener('fullscreenchange', handleFsChange)
    return () => document.removeEventListener('fullscreenchange', handleFsChange)
  }, [isImmersive])

  // Screen Wake Lock API during active immersive tracking
  useEffect(() => {
    const isAnyTrackingRunning = active?.status === 'running' || activeFocus?.status === 'running'
    if (isImmersive && isAnyTrackingRunning) {
      if ('wakeLock' in navigator) {
        navigator.wakeLock.request('screen').then(lock => {
          wakeLockRef.current = lock
        }).catch(() => {})
      }
    } else {
      if (wakeLockRef.current) {
        wakeLockRef.current.release().catch(() => {})
        wakeLockRef.current = null
      }
    }
    return () => {
      if (wakeLockRef.current) {
        wakeLockRef.current.release().catch(() => {})
        wakeLockRef.current = null
      }
    }
  }, [isImmersive, active?.status, activeFocus?.status])

  // Keyboard shortcuts: Space (Start/Pause), Escape (Exit), R (Reset when stopped/paused)
  useEffect(() => {
    if (!isImmersive) return
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      if (target?.tagName === 'INPUT' || target?.tagName === 'TEXTAREA' || target?.isContentEditable) return

      const hasPendingAllocModal = Boolean(
        activeFocus?.pendingAllocation && allocationMinimizedId !== activeFocus.pendingAllocation.id
      )

      if (e.key === 'Escape') {
        e.preventDefault()
        if (hasPendingAllocModal && activeFocus?.pendingAllocation) {
          setAllocationMinimizedId(activeFocus.pendingAllocation.id)
          return
        }
        if (customExtendOpen) {
          setCustomExtendOpen(false)
          setCustomExtendError(null)
          return
        }
        exitImmersive()
      } else if (hasPendingAllocModal) {
        return
      } else if (e.code === 'Space') {
        e.preventDefault()
        revealControls()
        if (clockMode === 'focus') {
          if (!activeFocus) {
            startFocus()
          } else if (activeFocus.status === 'running') {
            pauseFocus()
          } else if (activeFocus.status === 'paused') {
            resumeFocus()
          }
        } else if (!active) {
          if (clockMode === 'stopwatch') startStopwatch()
          else startTimer()
        } else {
          if (active.status === 'running') pause()
          else resume()
        }
      } else if (e.key === 'r' || e.key === 'R') {
        if (clockMode === 'focus') {
          if (!activeFocus || activeFocus.status === 'paused') {
            e.preventDefault()
            revealControls()
            discardFocusSession()
          }
        } else if (!active || active.status === 'paused') {
          e.preventDefault()
          revealControls()
          reset()
        }
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [isImmersive, active, activeFocus, clockMode, revealControls, allocationMinimizedId, customExtendOpen])

  // Click outside to close sidebar layout menu
  useEffect(() => {
    if (!sidebarMenuOpen) return
    const handleClickOutside = (e: MouseEvent) => {
      if (sidebarMenuRef.current && !sidebarMenuRef.current.contains(e.target as Node)) {
        setSidebarMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [sidebarMenuOpen])

  // Handle mobile drawer Escape dismissal and body scroll lock
  useEffect(() => {
    if (!mobileNavOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileNavOpen(false)
    }
    window.addEventListener('keydown', handleKeyDown)
    const origOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      window.removeEventListener('keydown', handleKeyDown)
      document.body.style.overflow = origOverflow
    }
  }, [mobileNavOpen])

  // On laptop/desktop viewports (> 768px), touching or clicking anywhere on the compact sidebar expands it
  const handleSidebarClick = useCallback((e: React.MouseEvent<HTMLElement>) => {
    if (sidebarMode === 'compact' && typeof window !== 'undefined' && window.matchMedia('(min-width: 769px)').matches) {
      if (sidebarMenuRef.current && sidebarMenuRef.current.contains(e.target as Node)) {
        return
      }
      setSidebarMode('expanded')
    }
  }, [sidebarMode])

  // Keep PiP action dispatcher synced with latest React callbacks & state
  useEffect(() => {
    pipActionHandlerRef.current = (kind: MiniClockActionKind) => {
      switch (kind) {
        case 'pause':
          pause()
          break
        case 'resume':
          resume()
          break
        case 'pause_focus':
          pauseFocus()
          break
        case 'resume_focus':
          if (activeFocus?.status === 'paused') {
            resumeFocus()
          } else {
            setNow(Date.now())
          }
          break
        case 'skip_break':
          skipActiveBreak()
          break
        case 'reset_focus':
          resetFocusToSetup()
          break
        case 'dismiss_overtime':
          setCompletedTimer(null)
          break
        case 'start_focus':
          startFocus()
          break
        case 'start_timer':
          startTimer()
          break
        case 'start_stopwatch':
          startStopwatch()
          break
      }
    }
  })

  useEffect(() => {
    return () => {
      pipCleanupRef.current?.()
      if (pipRef.current && !pipRef.current.closed) {
        try { pipRef.current.close() } catch { /* ignore */ }
      }
    }
  }, [])

  // ── Picture-in-Picture ─────────────────────────────────────────────────────
  const openPip = async () => {
    if (!window.documentPictureInPicture) {
      alert('Floating mini-clock is not supported in this browser. Try the latest Chrome or Edge.')
      return
    }
    if (pipRef.current && !pipRef.current.closed) {
      try {
        pipRef.current.close()
      } catch { /* ignore */ }
      return
    }
    let pip: Window
    try {
      pip = await window.documentPictureInPicture.requestWindow({ width: 268, height: 168 })
    } catch {
      return
    }
    try {
      pipCleanupRef.current?.()
      pipRef.current = pip
      setPipOpen(true)

      const titleEl = pip.document.createElement('title')
      titleEl.textContent = 'Chrono'
      pip.document.head.replaceChildren(titleEl)

      document.querySelectorAll('link[rel="stylesheet"][href*="fonts.googleapis.com"]').forEach((link) => {
        const clone = pip.document.createElement('link')
        clone.rel = 'stylesheet'
        clone.href = (link as HTMLLinkElement).href
        pip.document.head.appendChild(clone)
      })

      const styleEl = pip.document.createElement('style')
      styleEl.textContent = `
        :root { color-scheme: light dark; }
        * { box-sizing: border-box; }
        [hidden] { display: none !important; }
        body {
          margin: 0;
          padding: 12px 14px;
          min-height: 100vh;
          display: grid;
          place-items: center;
          overflow: hidden;
          -webkit-font-smoothing: antialiased;
          font-family: 'Inter', -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", sans-serif;
          transition: background-color 180ms ease, color 180ms ease;
          --pip-bg: #EEF1F7;
          --pip-text: #202536;
          --pip-muted: #64708A;
          --pip-accent: #557FEA;
          --pip-break: #10B981;
          --pip-paused: #D97706;
          --pip-overdue: #EF4444;
          --pip-btn-bg: rgba(255, 255, 255, 0.72);
          --pip-btn-border: rgba(32, 37, 54, 0.12);
          --pip-btn-hover: rgba(255, 255, 255, 0.94);
          background: var(--pip-bg);
          color: var(--pip-text);
        }
        body[data-theme="dark"] {
          --pip-bg: #090B10;
          --pip-text: #F5F7FC;
          --pip-muted: #93A0B8;
          --pip-accent: #91AFFF;
          --pip-break: #34D399;
          --pip-paused: #FBBF24;
          --pip-overdue: #F87171;
          --pip-btn-bg: rgba(255, 255, 255, 0.08);
          --pip-btn-border: rgba(255, 255, 255, 0.14);
          --pip-btn-hover: rgba(255, 255, 255, 0.16);
        }
        .wrap {
          width: 100%;
          text-align: center;
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 3px;
        }
        .label {
          font-size: 10px;
          font-weight: 700;
          letter-spacing: 1.7px;
          text-transform: uppercase;
          color: var(--pip-accent);
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
          max-width: 100%;
        }
        body[data-tone="break"] .label { color: var(--pip-break); }
        body[data-tone="paused"] .label { color: var(--pip-paused); }
        body[data-tone="overdue"] .label { color: var(--pip-overdue); }
        body[data-tone="muted"] .label { opacity: 0.85; }
        .time {
          font-size: clamp(26px, 16vw, 40px);
          line-height: 1.08;
          font-weight: 600;
          font-variant-numeric: tabular-nums;
          font-feature-settings: "tnum" 1;
          letter-spacing: -0.03em;
          margin: 4px 0 2px;
          color: var(--pip-text);
          white-space: nowrap;
        }
        .time.compact-long {
          font-size: clamp(24px, 13.5vw, 35px);
        }
        body[data-clock-font="inter"] .time { font-family: 'Inter', -apple-system, BlinkMacSystemFont, sans-serif; }
        body[data-clock-font="manrope"] .time { font-family: 'Manrope', -apple-system, BlinkMacSystemFont, sans-serif; }
        body[data-clock-font="space-grotesk"] .time { font-family: 'Space Grotesk', -apple-system, BlinkMacSystemFont, sans-serif; }
        body[data-clock-font="jetbrains-mono"] .time { font-family: 'JetBrains Mono', monospace; }
        body[data-clock-style="clean"] .time { font-weight: 500; letter-spacing: -0.04em; }
        body[data-clock-style="digital"] .time { font-weight: 600; letter-spacing: 0.04em; font-feature-settings: "tnum" 1, "zero" 1; }
        body[data-clock-style="rounded"] .time { font-weight: 700; letter-spacing: -0.01em; }
        body[data-theme="dark"][data-clock-style="digital"] .time { text-shadow: 0 0 22px rgba(145, 175, 255, 0.35); }
        body[data-theme="dark"][data-tone="break"][data-clock-style="digital"] .time { text-shadow: 0 0 22px rgba(52, 211, 153, 0.3); }
        .status {
          font-size: 9px;
          font-weight: 700;
          letter-spacing: 1.6px;
          text-transform: uppercase;
          color: var(--pip-muted);
          min-height: 12px;
        }
        body[data-tone="overdue"] .status { color: var(--pip-overdue); }
        body[data-tone="break"] .status { color: var(--pip-break); opacity: 0.9; }
        body[data-tone="paused"] .status { color: var(--pip-paused); }
        .actions {
          display: flex;
          align-items: center;
          justify-content: center;
          gap: 6px;
          margin-top: 6px;
        }
        .pip-action-btn {
          appearance: none;
          border: 1px solid var(--pip-btn-border);
          background: var(--pip-btn-bg);
          color: var(--pip-text);
          font: 600 11px/1 inherit;
          padding: 5px 11px;
          border-radius: 999px;
          cursor: pointer;
          transition: background-color 140ms ease, border-color 140ms ease, transform 100ms ease;
        }
        .pip-action-btn:hover { background: var(--pip-btn-hover); }
        .pip-action-btn:active { transform: scale(0.96); }
      `
      pip.document.head.appendChild(styleEl)

      const wrap = pip.document.createElement('div')
      wrap.className = 'wrap'

      const labelEl = pip.document.createElement('div')
      labelEl.className = 'label'

      const timeEl = pip.document.createElement('div')
      timeEl.className = 'time'

      const statusEl = pip.document.createElement('div')
      statusEl.className = 'status'

      const actionsEl = pip.document.createElement('div')
      actionsEl.className = 'actions'

      const primaryBtn = pip.document.createElement('button')
      primaryBtn.type = 'button'
      primaryBtn.className = 'pip-action-btn'

      const secondaryBtn = pip.document.createElement('button')
      secondaryBtn.type = 'button'
      secondaryBtn.className = 'pip-action-btn'

      actionsEl.append(primaryBtn, secondaryBtn)
      wrap.append(labelEl, timeEl, statusEl, actionsEl)
      pip.document.body.replaceChildren(wrap)

      let currentPrimaryKind: MiniClockActionKind | null = null
      let currentSecondaryKind: MiniClockActionKind | null = null

      primaryBtn.addEventListener('click', () => {
        if (currentPrimaryKind) {
          pipActionHandlerRef.current(currentPrimaryKind)
        }
      })
      secondaryBtn.addEventListener('click', () => {
        if (currentSecondaryKind) {
          pipActionHandlerRef.current(currentSecondaryKind)
        }
      })

      let cleanedUp = false
      const timerHost = typeof pip.setInterval === 'function' ? pip : window
      let intervalId = 0

      const cleanup = () => {
        if (cleanedUp) return
        cleanedUp = true
        timerHost.clearInterval(intervalId)
        document.removeEventListener('visibilitychange', handleVisibility)
        pip.removeEventListener('pagehide', cleanup)
        if (pipRef.current === pip) {
          pipRef.current = null
        }
        if (pipUpdateRef.current === update) {
          pipUpdateRef.current = null
        }
        if (pipCleanupRef.current === cleanup) {
          pipCleanupRef.current = null
        }
        setPipOpen(false)
      }

      const update = () => {
        if (pip.closed) {
          cleanup()
          return
        }
        const nowMs = Date.now()
        const snapshot = getMiniClockSnapshot(pipSnapshotInputRef.current, nowMs)
        const appearance = pipAppearanceRef.current

        if (pip.document.body.dataset.theme !== appearance.theme) {
          pip.document.body.dataset.theme = appearance.theme
        }
        if (pip.document.body.dataset.clockFont !== appearance.clockFont) {
          pip.document.body.dataset.clockFont = appearance.clockFont
        }
        if (pip.document.body.dataset.clockStyle !== appearance.clockStyle) {
          pip.document.body.dataset.clockStyle = appearance.clockStyle
        }
        if (pip.document.body.dataset.tone !== snapshot.tone) {
          pip.document.body.dataset.tone = snapshot.tone
        }
        if (pip.document.title !== snapshot.documentTitle) {
          pip.document.title = snapshot.documentTitle
        }
        if (labelEl.textContent !== snapshot.label) {
          labelEl.textContent = snapshot.label
        }
        if (timeEl.textContent !== snapshot.timeText) {
          timeEl.textContent = snapshot.timeText
        }
        timeEl.classList.toggle('compact-long', snapshot.timeText.length >= 8)
        if (statusEl.textContent !== snapshot.sublabel) {
          statusEl.textContent = snapshot.sublabel
        }

        if (snapshot.primaryAction) {
          currentPrimaryKind = snapshot.primaryAction.kind
          primaryBtn.hidden = false
          if (primaryBtn.textContent !== snapshot.primaryAction.label) {
            primaryBtn.textContent = snapshot.primaryAction.label
          }
        } else {
          currentPrimaryKind = null
          primaryBtn.hidden = true
        }

        if (snapshot.secondaryAction) {
          currentSecondaryKind = snapshot.secondaryAction.kind
          secondaryBtn.hidden = false
          if (secondaryBtn.textContent !== snapshot.secondaryAction.label) {
            secondaryBtn.textContent = snapshot.secondaryAction.label
          }
        } else {
          currentSecondaryKind = null
          secondaryBtn.hidden = true
        }

        actionsEl.hidden = !snapshot.primaryAction && !snapshot.secondaryAction

        if (snapshot.needsStateSync && nowMs - pipLastSyncTickRef.current >= 250) {
          pipLastSyncTickRef.current = nowMs
          setNow(nowMs)
        }
      }

      const handleVisibility = () => update()
      intervalId = timerHost.setInterval(update, 200)
      pipUpdateRef.current = update
      pipCleanupRef.current = cleanup
      document.addEventListener('visibilitychange', handleVisibility)
      pip.addEventListener('pagehide', cleanup)
      update()
    } catch (err) {
      console.error('Failed to open or update floating mini-clock:', err)
    }
  }

  // ── Manual session ─────────────────────────────────────────────────────────
  const addManual = () => {
    const start=new Date(`${manualDate}T${manualStart}`).getTime(), end=new Date(`${manualDate}T${manualEnd}`).getTime()
    if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start) return alert('Please choose a valid time range.')
    saveSession({start,end,duration:(end-start)/1000,category:manualCat,subcategory:manualSub,source:'manual',notes:manualNotes.trim()||undefined})
    setManualNotes('')
    setManualOpen(false)
  }

  // ── Export CSV & JSON ──────────────────────────────────────────────────────
  const exportCSV=()=>{
    const rows=[['Date','Start','End','Duration seconds','Category','Subcategory','Source','Notes'],...sessions.map(s=>[dateKey(s.start),timeLabel(s.start),timeLabel(s.end),Math.round(s.duration),categories.find(c=>c.id===s.category)?.name||'',s.subcategory,s.source,s.notes||''])]
    const csv=rows.map(r=>r.map(v=>`"${String(v).replaceAll('"','""')}"`).join(',')).join('\n')
    const url=URL.createObjectURL(new Blob([csv],{type:'text/csv'}))
    const a=document.createElement('a'); a.href=url; a.download='chrono-history.csv'; a.click(); URL.revokeObjectURL(url)
  }

  const exportJSON=()=>{
    const payload={
      exportedAt: new Date().toISOString(),
      user: user?.email ?? 'local-user',
      sessions,
      categories,
      preferences: {
        theme,
        dailyGoalHours: Number(goal)||4,
        appFont,
        clockFont,
        clockStyle,
        sidebarMode,
        dayStartHour,
        weekStartsOn,
        focusPreferences: focusPrefs,
      }
    }
    const url=URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'}))
    const a=document.createElement('a'); a.href=url; a.download='chrono-backup.json'; a.click(); URL.revokeObjectURL(url)
  }

  // ── Computed analytics ────────────────────────────────────────────────────
  const dailyGoalSeconds=Math.max(1,Number(goal)||4)*3600
  const progress=Math.min(100,totalToday/dailyGoalSeconds*100)
  const categoryTotals=categories.map(c=>({
    ...c,
    total:sessions.filter(s=>!isSessionBreak(s, categories) && s.category===c.id).reduce((a,s)=>a+getSessionDayOverlap(s,todayRange.start,todayRange.end),0)
  })).filter(c=>c.total>0)
  const allTime=sessions.filter(s=>!isSessionBreak(s, categories)).reduce((a,s)=>a+s.duration,0)
  const weekRange=useMemo(()=>{
    return getWeekRange(now, dayStartHour, weekStartsOn);
  },[now, dayStartHour, weekStartsOn]);
  const weekTotal=useMemo(()=>{
    const past = sessions.filter(s=>!isSessionBreak(s, categories)).reduce((a,s)=>a+getSessionDayOverlap(s,weekRange.start,weekRange.end),0)
    let curr = (active && active.startedAt)
      ? getSessionDayOverlap({
          start: active.startedAt,
          end: now,
          duration: active.mode === 'stopwatch' ? elapsed : active.duration - elapsed
        }, weekRange.start, weekRange.end)
      : (active && !active.startedAt)
        ? (active.mode === 'stopwatch' ? elapsed : active.duration - elapsed)
        : 0;

    if (activeFocus && activeFocus.currentPhase === 'focus') {
      let focusElapsed = activeFocus.phaseElapsed;
      if (activeFocus.status === 'running' && activeFocus.phaseStartedAt) {
        focusElapsed += Math.max(0, (now - activeFocus.phaseStartedAt) / 1000);
      }
      focusElapsed = Math.min(activeFocus.phaseDuration, focusElapsed);
      if (activeFocus.phaseStartedAt) {
        const focusStart = activeFocus.phaseStartedAt - (activeFocus.phaseElapsed * 1000);
        curr += getSessionDayOverlap(
          {
            start: focusStart,
            end: now,
            duration: focusElapsed
          },
          weekRange.start,
          weekRange.end
        );
      } else {
        curr += focusElapsed;
      }
    }

    return past + curr;
  },[sessions, categories, active, elapsed, activeFocus, now, weekRange]);

  // ── Focus Sessions & Countdown Timer V2 UI view derivations ─────────────────
  const focusRemainingSeconds = activeFocus ? getPhaseRemainingTime(activeFocus, now) : 0
  const timerRemainingSeconds = active?.mode === 'timer' ? elapsed : 0
  const extensionThresholdSeconds = focusPrefs.extensionThresholdMinutes * 60
  const showFocusExtensionControls = Boolean(
    clockMode === 'focus' &&
    activeFocus &&
    activeFocus.status !== 'idle' &&
    activeFocus.status !== 'completed' &&
    activeFocus.status !== 'cancelled' &&
    focusRemainingSeconds > 0 &&
    focusRemainingSeconds <= extensionThresholdSeconds &&
    (activeFocus.status === 'running' || activeFocus.phaseElapsed > 0)
  )
  const showTimerExtensionControls = Boolean(
    clockMode === 'timer' &&
    active?.mode === 'timer' &&
    timerRemainingSeconds > 0 &&
    timerRemainingSeconds <= extensionThresholdSeconds
  )
  const showExtensionControls = showFocusExtensionControls || showTimerExtensionControls
  const extensionTargetLabel: 'focus' | 'timer' = clockMode === 'timer' ? 'timer' : 'focus'
  const canExtendNow = Boolean(
    (clockMode === 'focus' && activeFocus && activeFocus.status === 'running' && focusRemainingSeconds > 0) ||
    (clockMode === 'timer' && active?.mode === 'timer' && active.status === 'running' && timerRemainingSeconds > 0)
  )

  useEffect(() => {
    setCustomExtendOpen(false)
    setCustomExtendInput('')
    setCustomExtendError(null)
  }, [clockMode])
  const canTakeBreakNow = Boolean(
    activeFocus &&
    activeFocus.currentPhase === 'focus' &&
    (activeFocus.status === 'running' || activeFocus.status === 'paused') &&
    !getNextPhaseInfo('focus', activeFocus.currentCycle, activeFocus.config).isCompleted
  )
  const pendingAlloc = activeFocus && activeFocus.status !== 'completed' && activeFocus.status !== 'cancelled'
    ? (activeFocus.pendingAllocation ?? null)
    : null
  const allocationModalOpen = Boolean(pendingAlloc && allocationMinimizedId !== pendingAlloc.id)
  const allocationEligibleCycles = pendingAlloc && activeFocus
    ? getRemainingFocusCycles(
        activeFocus.currentPhase === 'focus' && activeFocus.currentCycle > pendingAlloc.sourceCycle
          ? activeFocus.currentCycle - 1
          : pendingAlloc.sourceCycle,
        activeFocus.config.totalCycles
      )
    : []

  const formatSecondsFriendly = (sec: number): string => {
    const clean = Math.max(0, Math.round(sec))
    const m = Math.floor(clean / 60)
    const s = clean % 60
    if (m === 0) return `${s} ${s === 1 ? 'second' : 'seconds'}`
    if (s === 0) return `${m} ${m === 1 ? 'minute' : 'minutes'}`
    return `${m}m ${s}s`
  }

  // ── Auth loading state ────────────────────────────────────────────────────
  if (authLoading) {
    return (
      <div className="auth-loading">
        <div className="auth-loading-mark"><Clock3 size={28} /></div>
        <p>Loading Chrono…</p>
      </div>
    )
  }

  // ── Show Login Screen if Supabase is configured and user is not signed in ──
  const isLocalActive = !isConfigured || localModeOverride
  if (!isLocalActive && !user) {
    return (
      <LoginScreen
        isConfigured={isConfigured}
        onSignIn={signIn}
        onSignUp={signUp}
        onGoogleSignIn={signInWithGoogle}
        onReset={resetPassword}
        onContinueLocal={() => setLocalModeOverride(true)}
        loading={authLoading}
        error={authError}
        success={authSuccess}
        clearError={clearError}
      />
    )
  }

  // ── Main Chrono Application ───────────────────────────────────────────────
  return (
    <div className="app-shell" data-sidebar={sidebarMode}>
      {/* Mobile Drawer Backdrop */}
      {mobileNavOpen && (
        <div
          className="sidebar-backdrop"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      <aside
        className={`sidebar ${mobileNavOpen ? 'mobile-open' : ''}`}
        aria-label="Main Navigation"
        onClick={handleSidebarClick}
        title={sidebarMode === 'compact' ? "Click or tap anywhere to expand sidebar" : undefined}
      >
        <div className="sidebar-header">
          <div className="brand">
            <div className="brand-text"><b>Chrono</b><span>TIME TRACKER</span></div>
          </div>
          <div className="sidebar-controls">
            {/* Mobile close button (visible only in mobile drawer) */}
            <LiquidGlass
              as="button"
              className="round-btn sidebar-ctrl-btn mobile-nav-close"
              onClick={() => setMobileNavOpen(false)}
              title="Close navigation"
              aria-label="Close navigation"
              radius={999}
              bevelDepth={8}
              scale={18}
            >
              <X size={15}/>
            </LiquidGlass>

            {/* Button 1: Sidebar Mode Dropdown (Desktop) */}
            <div
              className="sidebar-mode-control"
              ref={sidebarMenuRef}
              onClick={(e) => e.stopPropagation()}
            >
              <LiquidGlass
                as="button"
                className="round-btn sidebar-ctrl-btn"
                onClick={() => setSidebarMenuOpen(prev => !prev)}
                title="Sidebar layout options"
                radius={999}
                bevelDepth={8}
                scale={18}
              >
                <PanelLeft size={15}/>
              </LiquidGlass>
              {sidebarMenuOpen && (
                <div className="sidebar-mode-menu">
                  <div className="menu-header">Sidebar View</div>
                  {([
                    ['expanded', PanelLeft, 'Expanded'],
                    ['compact', Sidebar, 'Compact'],
                    ['hidden', PanelLeftClose, 'Hidden'],
                  ] as const).map(([mode, Icon, label]) => (
                    <button
                      key={mode}
                      type="button"
                      className={`sidebar-menu-item ${sidebarMode === mode ? 'active' : ''}`}
                      onClick={() => { setSidebarMode(mode); setSidebarMenuOpen(false); }}
                    >
                      <Icon size={15}/>
                      <div className="item-text">
                        <b>{label}</b>
                      </div>
                      {sidebarMode === mode && <Check size={14} className="check-icon"/>}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Button 2: Dedicated Open and close sidebar toggle button (Desktop) */}
            <LiquidGlass
              as="button"
              className="round-btn sidebar-ctrl-btn sidebar-toggle-btn"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation()
                setSidebarMode(prev => prev === 'expanded' ? 'compact' : 'expanded')
              }}
              title={sidebarMode === 'expanded' ? "Close sidebar" : "Open sidebar"}
              radius={999}
              bevelDepth={8}
              scale={18}
            >
              {sidebarMode === 'expanded' ? <PanelLeftClose size={15}/> : <PanelLeftOpen size={15}/>}
            </LiquidGlass>
          </div>
        </div>
        <div className="nav-label">YOUR SPACE</div>
        <nav>
          {([['clock',Clock3,'Clock'],['analytics',BarChart3,'Insights'],['calendar',CalendarDays,'Calendar'],['history',History,'History'],['settings',Settings,'Settings']] as const).map(([id,Icon,label])=>(
            <LiquidGlass as="button" key={id} className={`nav-item ${page===id?'active':''}`} onClick={()=>navigateTo(id)} title={label} radius={14} bevelDepth={8} scale={20}>
              <Icon size={18}/>
              <span>{label}</span>
              {id==='clock'&&(active || (activeFocus && activeFocus.status !== 'completed' && activeFocus.status !== 'cancelled'))&&<i className="nav-live"/>}
            </LiquidGlass>
          ))}
        </nav>
        <div className="sidebar-bottom">
          {user ? (
            <LiquidGlass
              as="button"
              className="nav-item signout-btn"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation()
                signOut()
                setMobileNavOpen(false)
              }}
              title="Sign out"
              radius={14}
              bevelDepth={8}
              scale={20}
            >
              <LogOut size={16}/><span>Sign out</span>
            </LiquidGlass>
          ) : isConfigured ? (
            <LiquidGlass
              as="button"
              className="nav-item"
              onClick={(e: React.MouseEvent) => {
                e.stopPropagation()
                setLocalModeOverride(false)
                setMobileNavOpen(false)
              }}
              title="Sign in"
              radius={14}
              bevelDepth={8}
              scale={20}
            >
              <LogIn size={16}/><span>Sign in</span>
            </LiquidGlass>
          ) : null}
        </div>
      </aside>

      <main className="main-area">
        <LiquidGlass
          as="header"
          className="topbar"
          radius={999}
          bevelDepth={8}
          scale={18}
        >
          <div className="topbar-left">
            {/* Mobile Nav Trigger Button */}
            <LiquidGlass
              as="button"
              className="round-btn mobile-nav-trigger"
              onClick={() => setMobileNavOpen(true)}
              title="Open navigation menu"
              aria-label="Open navigation menu"
              radius={999}
              bevelDepth={8}
              scale={18}
            >
              <Menu size={16}/>
            </LiquidGlass>

            {sidebarMode === 'hidden' && (
              <LiquidGlass
                as="button"
                className="soft-btn restore-sidebar-btn"
                onClick={() => setSidebarMode('expanded')}
                title="Show sidebar navigation"
                radius={999}
                bevelDepth={8}
                scale={18}
              >
                <PanelLeftOpen size={15}/>
                <span>Sidebar</span>
              </LiquidGlass>
            )}
            <div className="breadcrumb">
              <span className="breadcrumb-root">My space <span>/</span></span> <b>{({clock:'Clock',analytics:'Insights',calendar:'Calendar',history:'History',settings:'Settings'})[page]}</b>
            </div>
          </div>
          <div className="top-actions">
            {user ? (
              <>
                <SyncStatus status={syncStatus} errorMessage={syncError} lastSynced={lastSynced} pendingCount={syncPendingCount} />
                <CloudIndicator status={syncStatus} pendingCount={syncPendingCount} />
              </>
            ) : (
              <span className="sync-badge sync-offline" title="Local storage only — Supabase sign-in inactive">
                <CloudOff size={13} />
                <span>Local Mode</span>
              </span>
            )}

            <LiquidGlass
              as="button"
              type="button"
              className={`serene-theme-toggle ${theme}`}
              onClick={()=>setTheme(theme==='light'?'dark':'light')}
              aria-label={`Switch to ${theme==='light'?'dark':'light'} mode`}
              radius={999}
              bevelDepth={8}
              scale={20}
            >
              <div className="toggle-track">
                <span className={`toggle-icon sun ${theme==='light'?'active':''}`}><Sun size={14}/></span>
                <span className={`toggle-icon moon ${theme==='dark'?'active':''}`}><Moon size={14}/></span>
                <div className="toggle-thumb"/>
              </div>
            </LiquidGlass>
          </div>
        </LiquidGlass>

        {page==='clock' && (
          <div className="page-content clock-page" key="clock">
            <div className="clock-viewport-screen">
              <div className="clock-intro">
                <div className="eyebrow">YOUR TIME, CLEARLY</div>
                <div className="clock-date-line">
                  {new Date(now).toLocaleDateString(undefined,{weekday:'long',month:'long',day:'numeric',year:'numeric'})}
                </div>
              </div>

              <section className="unified-clock-card">
                <div className="mode-switch" role="tablist" aria-label="Clock mode">
                  <LiquidGlass as="button" role="tab" aria-selected={clockMode==='stopwatch'} className={clockMode==='stopwatch'?'selected':''} disabled={!!active || (activeFocus !== null && activeFocus.status === 'running')} onClick={()=>setClockMode('stopwatch')} radius={999} bevelDepth={8} scale={20}>
                    <Clock3 size={16}/>
                    <span>Stopwatch</span>
                  </LiquidGlass>
                  <LiquidGlass as="button" role="tab" aria-selected={clockMode==='timer'} className={clockMode==='timer'?'selected':''} disabled={!!active || (activeFocus !== null && activeFocus.status === 'running')} onClick={()=>setClockMode('timer')} radius={999} bevelDepth={8} scale={20}>
                    <Timer size={16}/>
                    <span>Timer</span>
                  </LiquidGlass>
                  <LiquidGlass as="button" role="tab" aria-selected={clockMode==='focus'} className={clockMode==='focus'?'selected':''} disabled={!!active || (activeFocus !== null && activeFocus.status === 'running')} onClick={()=>setClockMode('focus')} radius={999} bevelDepth={8} scale={20}>
                    <Target size={16}/>
                    <span>Focus Session</span>
                  </LiquidGlass>
                </div>

                {clockMode === 'focus' ? (
                  activeFocus && activeFocus.status === 'completed' ? (
                    <div className="focus-completion-card">
                      <div className="focus-completion-title">FOCUS SESSION COMPLETED</div>
                      <div className="focus-completion-stats">
                        <div className="focus-stat-block">
                          <span>Focus time</span>
                          <b>{durationLabel(getFocusSessionTotals(activeFocus).totalFocusSeconds)}</b>
                        </div>
                        <div className="focus-stat-block">
                          <span>Break time</span>
                          <b>{durationLabel(getFocusSessionTotals(activeFocus).totalBreakSeconds)}</b>
                        </div>
                        <div className="focus-stat-block">
                          <span>Completed</span>
                          <b>{getFocusSessionTotals(activeFocus).completedCycles} of {activeFocus.config.totalCycles}</b>
                        </div>
                      </div>
                      {(() => {
                        const acc = getFocusSessionAccounting(activeFocus)
                        const parts: string[] = []
                        if (acc.extendedFocusSeconds > 0) parts.push(`+${durationLabel(acc.extendedFocusSeconds)} focus extended`)
                        if (acc.extendedBreakSeconds > 0) parts.push(`+${durationLabel(acc.extendedBreakSeconds)} break extended`)
                        if (acc.reallocatedFocusSeconds > 0) parts.push(`${durationLabel(acc.reallocatedFocusSeconds)} reallocated`)
                        if (acc.discardedFocusSeconds > 0) parts.push(`${durationLabel(acc.discardedFocusSeconds)} unused discarded`)
                        if (parts.length === 0) return null
                        return <div className="focus-completion-meta">{parts.join(' · ')}</div>
                      })()}
                      <LiquidGlass as="button" className="primary-btn clock-start" onClick={resetFocusToSetup} radius={999} bevelDepth={12} scale={26}>
                        New Session
                      </LiquidGlass>
                    </div>
                  ) : activeFocus ? (
                    <>
                      <div className={`unified-clock-display clock-style-${clockStyle}`} aria-live="off">
                        {fmt(getPhaseRemainingTime(activeFocus, now))}
                      </div>
                      <div className={`focus-phase-badge ${activeFocus.currentPhase !== 'focus' ? 'phase-break' : ''}`}>
                        <span>{activeFocus.currentPhase === 'focus' ? 'FOCUS' : activeFocus.currentPhase === 'long_break' ? 'LONG BREAK' : 'SHORT BREAK'}</span>
                        <span>·</span>
                        <span>CYCLE {activeFocus.currentCycle} OF {activeFocus.config.totalCycles}</span>
                      </div>
                      <div className="clock-status">
                        {activeFocus.status === 'running'
                          ? (activeFocus.currentPhase === 'focus' ? 'FOCUS IN PROGRESS' : 'BREAK TIME')
                          : 'PAUSED'}
                      </div>
                      <div className="unified-controls">
                        <LiquidGlass as="button" className="primary-btn clock-start" onClick={activeFocus.status === 'running' ? pauseFocus : resumeFocus} radius={999} bevelDepth={12} scale={32}>
                          {activeFocus.status === 'running' ? <Pause size={17}/> : <Play size={17}/>} {activeFocus.status === 'running' ? 'Pause' : 'Resume'}
                        </LiquidGlass>
                        {canTakeBreakNow && (
                          <LiquidGlass as="button" className="soft-btn" onClick={handleTakeBreakNow} radius={999} bevelDepth={10} scale={22}>
                            <Coffee size={16}/> Take Break Now
                          </LiquidGlass>
                        )}
                        {activeFocus.currentPhase !== 'focus' && (
                          <LiquidGlass as="button" className="soft-btn" onClick={skipActiveBreak} radius={999} bevelDepth={10} scale={22}>
                            <FastForward size={16}/> End Break Now
                          </LiquidGlass>
                        )}
                        <LiquidGlass as="button" className="soft-btn" onClick={finishFocusSession} radius={999} bevelDepth={10} scale={22}>
                          <Check size={16}/> End session
                        </LiquidGlass>
                        <LiquidGlass as="button" className="round-btn" onClick={discardFocusSession} title="Discard session" radius={999} bevelDepth={10} scale={22}>
                          <RotateCcw size={16}/>
                        </LiquidGlass>
                        <LiquidGlass as="button" className="round-btn" onClick={enterImmersive} title="Immersive full-screen mode" radius={999} bevelDepth={10} scale={22}>
                          <Maximize2 size={16}/>
                        </LiquidGlass>
                      </div>
                      {pendingAlloc && allocationMinimizedId === pendingAlloc.id && (
                        <div className="focus-pending-alloc-banner">
                          <span>{formatSecondsFriendly(pendingAlloc.unusedSeconds)} of planned focus time is unallocated.</span>
                          <LiquidGlass as="button" className="soft-btn focus-pending-alloc-btn" onClick={() => setAllocationMinimizedId(null)} radius={999} bevelDepth={6} scale={14}>
                            Choose option
                          </LiquidGlass>
                        </div>
                      )}
                    </>
                  ) : (
                    <>
                      <div className={`unified-clock-display clock-style-${clockStyle}`} aria-live="off">
                        {fmt(focusConfig.focusDuration)}
                      </div>
                      <div className="clock-status">
                        READY TO FOCUS
                      </div>
                      <div className="focus-setup-panel">
                        <div className="focus-presets-bar">
                          {(['pomodoro', 'deep_work', 'extended_focus', 'custom'] as const).map(p => (
                            <LiquidGlass
                              as="button"
                              key={p}
                              className={focusConfig.preset === p ? 'chosen' : ''}
                              onClick={() => selectFocusPreset(p)}
                              radius={999} bevelDepth={6} scale={16}
                            >
                              {p === 'pomodoro' ? 'Pomodoro' : p === 'deep_work' ? 'Deep Work' : p === 'extended_focus' ? 'Extended Focus' : 'Custom'}
                            </LiquidGlass>
                          ))}
                        </div>

                        <div className="focus-config-grid">
                          <div className="focus-config-item">
                            <span className="config-label">Focus</span>
                            <div className="focus-config-input-wrap">
                              <input
                                type="number"
                                min="1"
                                max="720"
                                value={Math.round(focusConfig.focusDuration / 60)}
                                onChange={e => updateFocusMinutes('focus', Number(e.target.value))}
                              />
                              <span className="config-unit">min</span>
                            </div>
                          </div>
                          <div className="focus-config-item">
                            <span className="config-label">Short break</span>
                            <div className="focus-config-input-wrap">
                              <input
                                type="number"
                                min="1"
                                max="180"
                                value={Math.round(focusConfig.shortBreakDuration / 60)}
                                onChange={e => updateFocusMinutes('shortBreak', Number(e.target.value))}
                              />
                              <span className="config-unit">min</span>
                            </div>
                          </div>
                          <div className="focus-config-item">
                            <span className="config-label">Long break</span>
                            <div className="focus-config-input-wrap">
                              <input
                                type="number"
                                min="1"
                                max="360"
                                value={Math.round(focusConfig.longBreakDuration / 60)}
                                onChange={e => updateFocusMinutes('longBreak', Number(e.target.value))}
                              />
                              <span className="config-unit">min</span>
                            </div>
                          </div>
                          <div className="focus-config-item">
                            <span className="config-label">Cycles</span>
                            <div className="focus-config-input-wrap">
                              <input
                                type="number"
                                min="1"
                                max="24"
                                value={focusConfig.totalCycles}
                                onChange={e => updateFocusCycles('cycles', Number(e.target.value))}
                              />
                              <span className="config-unit">cycles</span>
                            </div>
                          </div>
                          <div className="focus-config-item">
                            <span className="config-label">Long break every</span>
                            <div className="focus-config-input-wrap">
                              <input
                                type="number"
                                min="1"
                                max="24"
                                value={focusConfig.longBreakEvery}
                                onChange={e => updateFocusCycles('longBreakEvery', Number(e.target.value))}
                              />
                              <span className="config-unit">cycles</span>
                            </div>
                          </div>
                        </div>

                        <div className="focus-options-row">
                          <label className="focus-toggle-label">
                            <input
                              type="checkbox"
                              checked={focusConfig.autoStartNextPhase}
                              onChange={e => setFocusConfig(prev => ({ ...prev, autoStartNextPhase: e.target.checked }))}
                            />
                            <span>Auto-start next phase</span>
                          </label>
                          <label className="focus-toggle-label">
                            <input
                              type="checkbox"
                              checked={focusConfig.soundEnabled}
                              onChange={e => setFocusConfig(prev => ({ ...prev, soundEnabled: e.target.checked }))}
                            />
                            <span>Sound alerts</span>
                          </label>
                        </div>

                        <div className="focus-estimate-bar">
                          <span>Estimate: <b>{Math.round(focusEstimate.totalFocusSeconds / 60)}m</b> focus + <b>{Math.round(focusEstimate.totalBreakSeconds / 60)}m</b> break = <b>{durationLabel(focusEstimate.totalSessionSeconds)}</b></span>
                        </div>

                        <div className="unified-controls">
                          <LiquidGlass as="button" className="primary-btn clock-start" onClick={startFocus} radius={999} bevelDepth={12} scale={32}>
                            <Play size={17} fill="currentColor"/> Start focus session
                          </LiquidGlass>
                          <LiquidGlass as="button" className="round-btn" onClick={enterImmersive} title="Immersive full-screen mode" radius={999} bevelDepth={10} scale={22}>
                            <Maximize2 size={16}/>
                          </LiquidGlass>
                        </div>
                      </div>
                    </>
                  )
                ) : (
                  <>
                    <div className={`unified-clock-display clock-style-${clockStyle}`} aria-live="off">
                      {active ? (
                        active.mode==='stopwatch' ? fmtHms(elapsed) : fmt(elapsed)
                      ) : completedTimer ? (
                        `-${fmt(Math.max(0, Math.floor((now - completedTimer.finishedAt)/1000)))}`
                      ) : clockMode==='stopwatch' ? (
                        '00:00:00'
                      ) : (
                        fmt(Math.max(0,Number(timerInput||0)*60))
                      )}
                    </div>
                    <div className={`clock-status ${completedTimer && !active ? 'overdue' : ''}`}>
                      {active ? (
                        active.status==='running' ? 'IN PROGRESS' : 'PAUSED'
                      ) : completedTimer ? (
                        `${Math.max(1, Math.round(completedTimer.duration/60))} MIN TIMER OVER`
                      ) : clockMode==='stopwatch' ? (
                        'READY WHEN YOU ARE'
                      ) : (
                        'SET A DURATION'
                      )}
                    </div>
                    {(!active && !completedTimer && clockMode==='timer') && (
                      <div className="duration-control">
                        <div className="duration-presets">{[5,15,25,45,60].map(n=><LiquidGlass as="button" key={n} className={Number(timerInput)===n?'chosen':''} onClick={()=>setTimerInput(String(n))} radius={999} bevelDepth={8} scale={18}>{n}m</LiquidGlass>)}</div>
                        <label className="duration-custom">
                          <span>Custom</span>
                          <input aria-label="Timer duration in minutes" type="number" min="1" max="999" value={timerInput} onChange={e=>setTimerInput(e.target.value)}/>
                          <span>min</span>
                        </label>
                      </div>
                    )}
                    <div className="unified-controls">
                      {!active ? (
                        <>
                          <LiquidGlass as="button" className="primary-btn clock-start" onClick={clockMode==='stopwatch'?startStopwatch:startTimer} disabled={clockMode==='timer'&&(!Number(timerInput)||Number(timerInput)<=0)} radius={999} bevelDepth={12} scale={32}>
                            <Play size={17} fill="currentColor"/> Start {clockMode==='stopwatch'?'stopwatch':'timer'}
                          </LiquidGlass>
                          <LiquidGlass as="button" className="round-btn" onClick={enterImmersive} title="Immersive full-screen mode" radius={999} bevelDepth={10} scale={22}>
                            <Maximize2 size={16}/>
                          </LiquidGlass>
                        </>
                      ) : (
                        <>
                          <LiquidGlass as="button" className="primary-btn clock-start" onClick={active.status==='running'?pause:resume} radius={999} bevelDepth={12} scale={32}>
                            {active.status==='running'?<Pause size={17}/>:<Play size={17}/>} {active.status==='running'?'Pause':'Resume'}
                          </LiquidGlass>
                          <LiquidGlass as="button" className="soft-btn" onClick={stop} radius={999} bevelDepth={10} scale={22}>
                            <Check size={16}/> Finish
                          </LiquidGlass>
                          <LiquidGlass as="button" className="round-btn" onClick={reset} title="Discard session" radius={999} bevelDepth={10} scale={22}>
                            <RotateCcw size={16}/>
                          </LiquidGlass>
                          <LiquidGlass as="button" className="round-btn" onClick={enterImmersive} title="Immersive full-screen mode" radius={999} bevelDepth={10} scale={22}>
                            <Maximize2 size={16}/>
                          </LiquidGlass>
                        </>
                      )}
                    </div>
                  </>
                )}

                {/* Embedded Optional Activity & Mini Clock Row inside the main card */}
                <div className="clock-embedded-tagging">
                  <div className="embedded-tag-fields">
                    <label className="embedded-tag-label">
                      <span>Category (optional)</span>
                      <CustomSelect value={selectedCategory} onChange={v=>{setSelectedCategory(v);setSelectedSub('')}} placeholder="No category" options={categories.map(c=>({value:c.id,label:c.name}))} onAdd={name=>{const id=handleAddCategory(name);if(id){setSelectedCategory(id);setSelectedSub('')}}} addLabel="Add new category"/>
                    </label>
                    <label className="embedded-tag-label">
                      <span>Subcategory</span>
                      <CustomSelect value={selectedSub} onChange={setSelectedSub} placeholder="Optional" disabled={!currentCategory} options={(currentCategory?.subs||[]).map(s=>({value:s,label:s}))} onAdd={currentCategory?name=>handleAddSubcategory(currentCategory.id,name):undefined} addLabel="Add new subcategory"/>
                    </label>
                  </div>
                  <LiquidGlass as="button" className={`pip-btn embedded-pip-btn ${pipOpen ? 'active' : ''}`} onClick={openPip} aria-pressed={pipOpen} radius={999} bevelDepth={8} scale={18} title={pipOpen ? 'Close floating mini-clock' : 'Floating mini-clock'}>
                    <MoreHorizontal size={15}/> <span>Mini clock</span>
                  </LiquidGlass>
                </div>

                {completedTimer && !active && (
                  <div className="timer-complete-banner">
                    <div className="timer-complete-info">
                      <Sparkles size={18} className="complete-sparkle"/>
                      <div>
                        <b>{Math.max(1, Math.round(completedTimer.duration / 60))} min timer completed!</b>
                        <span>
                          Session saved (
                          {completedTimer.extendedDuration && completedTimer.extendedDuration > 0
                            ? `+${Math.round(completedTimer.extendedDuration / 60)}m extended · `
                            : ''}
                          {fmt(Math.max(0, Math.floor((now - completedTimer.finishedAt)/1000)))} overtime)
                        </span>
                      </div>
                    </div>
                    <LiquidGlass as="button" className="soft-btn" onClick={()=>setCompletedTimer(null)} radius={999} bevelDepth={6} scale={14}>
                      Dismiss
                    </LiquidGlass>
                  </div>
                )}
                <div className="clock-footnote">{active || activeFocus ? 'Your time is being recorded.' : 'One clock. Three ways to track your time.'}</div>

                {showExtensionControls && (
                  <FocusExtensionDock
                    targetLabel={extensionTargetLabel}
                    canExtend={canExtendNow}
                    customOpen={customExtendOpen}
                    customValue={customExtendInput}
                    customError={customExtendError}
                    onQuickExtend={(m) => handleExtendPhase(m)}
                    onToggleCustom={() => {
                      setCustomExtendOpen(prev => !prev)
                      setCustomExtendError(null)
                    }}
                    onCustomValueChange={(val) => {
                      setCustomExtendInput(val)
                      if (customExtendError) setCustomExtendError(null)
                    }}
                    onCustomSubmit={() => handleExtendPhase(customExtendInput)}
                    onCustomCancel={() => {
                      setCustomExtendOpen(false)
                      setCustomExtendInput('')
                      setCustomExtendError(null)
                    }}
                  />
                )}
              </section>
            </div>

            {/* Below-the-screen dashboard content */}
            <div className="clock-below-screen">
              <section className="summary-grid">
                <div className="summary-card today-summary">
                  <div className="summary-top"><span>YOUR DAY SO FAR</span><span className="summary-emoji">◷</span></div>
                  <div className="summary-value">{durationLabel(totalToday)}</div>
                  <div className="goal-line"><span>{Math.round(progress)}% of your {goal}h daily goal</span><span>{durationLabel(Math.max(0,dailyGoalSeconds-totalToday))} to go</span></div>
                  <div className="progress-track"><div style={{width:`${progress}%`}}/></div>
                </div>
                <div className="summary-card">
                  <div className="summary-top"><span>THIS WEEK</span><span className="summary-emoji">◷</span></div>
                  <div className="summary-value">{durationLabel(weekTotal)}</div>
                  <div className="summary-foot"><ArrowUpRight size={15}/> Your time, adding up</div>
                </div>
                <div className="summary-card">
                  <div className="summary-top"><span>ALL-TIME TRACKED</span><span className="summary-emoji">◷</span></div>
                  <div className="summary-value">{durationLabel(allTime)}</div>
                  <div className="summary-foot">{sessions.length} little sessions saved</div>
                </div>
              </section>

              <section className="lower-grid">
                <div className="panel activity-panel">
                  <div className="panel-heading">
                    <div><h3>Today's rhythm</h3><p>When your time happened</p></div>
                    <LiquidGlass as="button" className="text-link" onClick={()=>navigateTo('analytics')} radius={8} bevelDepth={4} scale={12}>See insights <ChevronRight size={15}/></LiquidGlass>
                  </div>
                  <HourlyChart sessions={sessionsWithLive} categories={categories} now={now} dayStartHour={dayStartHour}/>
                </div>
                <div className="panel recent-panel">
                  <div className="panel-heading">
                    <div><h3>Recent sessions</h3><p>Your latest little wins</p></div>
                    <LiquidGlass as="button" className="text-link" onClick={()=>navigateTo('history')} radius={8} bevelDepth={4} scale={12}>View all <ChevronRight size={15}/></LiquidGlass>
                  </div>
                  {todaySessions.length===0?<Empty text="No sessions yet. Start whenever you are ready."/>:todaySessions.slice(0,4).map(s=><SessionRow key={s.id} session={s} categories={categories}/>)}
                </div>
              </section>
            </div>
          </div>
        )}

        {page==='analytics' && (
          <div className="page-content" key="analytics">
            <PageTitle eyebrow="THE BIG PICTURE" title="Your time, at a glance." subtitle="Little patterns can tell you a lot."/>
            <div className="stats-row">
              <Stat label="Today" value={durationLabel(totalToday)} note="Tracked so far"/>
              <Stat label="This week" value={durationLabel(weekTotal)} note={weekStartsOn === 'monday' ? 'Since Monday' : 'Since Sunday'}/>
              <Stat label="All time" value={durationLabel(allTime)} note={`${sessions.length} sessions`}/>
            </div>
            <div className="panel chart-panel">
              <div className="panel-heading">
                <div>
                  <h3>When do you spend your time?</h3>
                  <p>24-hour rhythm · day starts at {formatHour12(dayStartHour)}</p>
                </div>
              </div>
              <InsightsLineChart
                sessions={sessionsWithLive}
                categories={categories}
                now={now}
                dayStartHour={dayStartHour}
              />
            </div>
            <div className="panel category-panel">
              <div className="panel-heading"><div><h3>Today's categories</h3><p>How your day is divided</p></div></div>
              {categoryTotals.length?categoryTotals.map(c=>(
                <div className="category-bar-row" key={c.id}>
                  <div className="category-name"><i style={{background:c.color}}/>{c.name}<b>{durationLabel(c.total)}</b></div>
                  <div className="progress-track"><div style={{width:`${totalToday?c.total/totalToday*100:0}%`,background:c.color}}/></div>
                </div>
              )):<Empty text="Your category breakdown will show up here."/>}
            </div>
          </div>
        )}

        {page==='calendar' && (
          <div className="page-content" key="calendar">
            <PageTitle eyebrow="YOUR LITTLE HISTORY" title="Every day adds up." subtitle="A gentle look back at the time you've made."/>
            <div className="panel calendar-panel">
              <div className="calendar-head">
                <LiquidGlass as="button" className="round-btn" onClick={()=>setMonth(new Date(month.getFullYear(),month.getMonth()-1,1))} radius={999} bevelDepth={8} scale={20}><ChevronLeft size={17}/></LiquidGlass>
                <h3>{month.toLocaleDateString(undefined,{month:'long',year:'numeric'})}</h3>
                <LiquidGlass as="button" className="round-btn" onClick={()=>setMonth(new Date(month.getFullYear(),month.getMonth()+1,1))} radius={999} bevelDepth={8} scale={20}><ChevronRight size={17}/></LiquidGlass>
              </div>
              <CalendarGrid
                month={month}
                sessions={sessions}
                categories={categories}
                dayStartHour={dayStartHour}
                weekStartsOn={weekStartsOn}
              />
              <div className="calendar-legend">
                <span>Less</span>
                {['var(--heat-1)','var(--heat-2)','var(--heat-3)','var(--heat-4)','var(--heat-5)'].map(c=><i key={c} style={{background:c}}/>)}
                <span>More</span>
              </div>
            </div>
            <div className="panel">
              <div className="panel-heading"><div><h3>Monthly little wins</h3><p>Time tracked this month</p></div></div>
              <div className="summary-value">
                {durationLabel(
                  (() => {
                    const daysInMonth = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
                    const monthStart = new Date(month.getFullYear(), month.getMonth(), 1, dayStartHour, 0, 0, 0).getTime();
                    const monthEnd = new Date(month.getFullYear(), month.getMonth(), daysInMonth + 1, dayStartHour, 0, 0, 0).getTime();
                    return sessions.reduce((sum, s) => sum + getSessionDayOverlap(s, monthStart, monthEnd), 0);
                  })()
                )}
              </div>
            </div>
          </div>
        )}

        {page==='history' && (
          <div className="page-content" key="history">
            <PageTitle eyebrow="ALL YOUR SESSIONS" title="The time you made." subtitle="Every focused moment, all in one place."/>
            <div className="history-toolbar">
              <CustomSelect value={filter} onChange={setFilter} options={[{value:"all",label:"All categories"},...categories.map(c=>({value:c.id,label:c.name}))]}/>
              <LiquidGlass as="button" className="soft-btn" onClick={()=>setManualOpen(true)} radius={999} bevelDepth={8} scale={22}><Plus size={16}/> Add past time</LiquidGlass>
              <LiquidGlass as="button" className="soft-btn" onClick={exportCSV} radius={999} bevelDepth={8} scale={22}><Download size={16}/> Export CSV</LiquidGlass>
              <LiquidGlass as="button" className="soft-btn" onClick={exportJSON} radius={999} bevelDepth={8} scale={22}><Download size={16}/> Export JSON</LiquidGlass>
            </div>
            <div className="panel history-list">
              {sessions.filter(s=>filter==='all'||s.category===filter).sort((a,b)=>b.start-a.start).length===0 ? (
                <Empty text="No sessions yet. Your story starts with one."/>
              ) : (
                sessions.filter(s=>filter==='all'||s.category===filter).sort((a,b)=>b.start-a.start).map(s=>(
                  <SessionRow
                    key={s.id}
                    session={s}
                    categories={categories}
                    editable
                    onDelete={()=>{
                      setSessions(prev=>prev.filter(x=>x.id!==s.id));
                      if(user) pushSessionDelete(s.cloudId, s.id);
                    }}
                  />
                ))
              )}
            </div>
          </div>
        )}

        {page==='settings' && (
          <div className="page-content" key="settings">
            <PageTitle eyebrow="MAKE IT YOURS" title="Preferences" subtitle="Set up the clock the way you like it."/>
            <div className="panel settings-panel">
              <div className="setting-row">
                <div><h3>Appearance theme</h3><p>Choose the light or dark ambient theme.</p></div>
                <div className="segmented">
                  <LiquidGlass as="button" className={theme==='light'?'selected':''} onClick={()=>setTheme('light')} radius={999} bevelDepth={8} scale={18}><Sun size={15}/> Light</LiquidGlass>
                  <LiquidGlass as="button" className={theme==='dark'?'selected':''} onClick={()=>setTheme('dark')} radius={999} bevelDepth={8} scale={18}><Moon size={15}/> Dark</LiquidGlass>
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <h3>Day starts at</h3>
                  <p>Choose when your tracking day resets.</p>
                </div>
                <div className="setting-day-start-select">
                  <CustomSelect
                    value={String(dayStartHour)}
                    onChange={v=>setDayStartHour(Number(v))}
                    options={[
                      { value: '0', label: '00:00 — Midnight (Default)' },
                      { value: '1', label: '01:00 AM' },
                      { value: '2', label: '02:00 AM' },
                      { value: '3', label: '03:00 AM' },
                      { value: '4', label: '04:00 AM' },
                      { value: '5', label: '05:00 AM' },
                      { value: '6', label: '06:00 AM' },
                    ]}
                  />
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <h3>Week starts on</h3>
                  <p>Choose the beginning of your tracking week.</p>
                </div>
                <div className="segmented">
                  <LiquidGlass as="button" className={weekStartsOn==='monday'?'selected':''} onClick={()=>setWeekStartsOn('monday')} radius={999} bevelDepth={8} scale={18}>Monday</LiquidGlass>
                  <LiquidGlass as="button" className={weekStartsOn==='sunday'?'selected':''} onClick={()=>setWeekStartsOn('sunday')} radius={999} bevelDepth={8} scale={18}>Sunday</LiquidGlass>
                </div>
              </div>

              <div className="setting-row">
                <div><h3>Sidebar navigation</h3><p>Choose how the sidebar appears across your workspace.</p></div>
                <div className="segmented">
                  <LiquidGlass as="button" className={sidebarMode==='expanded'?'selected':''} onClick={()=>setSidebarMode('expanded')} radius={999} bevelDepth={8} scale={18}><PanelLeft size={15}/> Expanded</LiquidGlass>
                  <LiquidGlass as="button" className={sidebarMode==='compact'?'selected':''} onClick={()=>setSidebarMode('compact')} radius={999} bevelDepth={8} scale={18}><Sidebar size={15}/> Compact</LiquidGlass>
                  <LiquidGlass as="button" className={sidebarMode==='hidden'?'selected':''} onClick={()=>setSidebarMode('hidden')} radius={999} bevelDepth={8} scale={18}><PanelLeftClose size={15}/> Hidden</LiquidGlass>
                </div>
              </div>

              <div className="setting-row" style={{flexDirection:'column',alignItems:'stretch',gap:'14px'}}>
                <div>
                  <h3>Application typography</h3>
                  <p>Curated typeface for the workspace interface. Updates live across all pages.</p>
                </div>
                <div className="typography-grid">
                  {APP_FONTS.map(f => (
                    <div
                      key={f.id}
                      className={`typography-card ${appFont === f.id ? 'selected' : ''}`}
                      onClick={() => setAppFont(f.id)}
                      style={{ fontFamily: f.family }}
                    >
                      <div className="typography-card-header">
                        <b>{f.name}</b>
                        <span className="font-badge">{f.tag}</span>
                      </div>
                      <div className="typography-card-sample" style={{ fontFamily: f.family }}>
                        {f.sample}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="setting-row" style={{flexDirection:'column',alignItems:'stretch',gap:'14px'}}>
                <div>
                  <h3>Clock digit font</h3>
                  <p>Independent typeface for the primary timer and stopwatch numerals.</p>
                </div>
                <div className="typography-grid">
                  {CLOCK_FONTS.map(f => (
                    <div
                      key={f.id}
                      className={`typography-card ${clockFont === f.id ? 'selected' : ''}`}
                      onClick={() => setClockFont(f.id)}
                    >
                      <div className="typography-card-header">
                        <b>{f.name}</b>
                        <span className="font-badge">{f.tag}</span>
                      </div>
                      <div className="clock-preview-sample" style={{ fontFamily: f.family }}>
                        25:00
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="setting-row" style={{flexDirection:'column',alignItems:'stretch',gap:'14px'}}>
                <div>
                  <h3>Clock display style</h3>
                  <p>Refines the weight, tracking, and optical feel of the clock numerals.</p>
                </div>
                <div className="typography-grid">
                  {CLOCK_STYLES.map(s => (
                    <div
                      key={s.id}
                      className={`typography-card ${clockStyle === s.id ? 'selected' : ''}`}
                      onClick={() => setClockStyle(s.id)}
                    >
                      <div className="typography-card-header">
                        <b>{s.name}</b>
                      </div>
                      <div className={`style-preview-sample clock-style-${s.id}`}>
                        00:25:00
                      </div>
                      <div className="typography-card-sample">
                        {s.description}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="setting-row">
                <div><h3>Daily goal</h3><p>A gentle target, not a rule.</p></div>
                <div className="goal-input">
                  <input type="number" min="1" max="24" value={goal} onChange={e=>setGoal(e.target.value)}/>
                  <span>hours / day</span>
                </div>
              </div>

              <div className="setting-row category-settings">
                <div><h3>Your categories</h3><p>Add or remove the labels you use.</p></div>
                <div className="category-manager">
                  {categories.map(c=>(
                    <div className="manage-cat" key={c.id}>
                      <i style={{background:c.color}}/>
                      <b>{c.name}</b>
                      <span>{c.subs.length} subcategories</span>
                      <LiquidGlass as="button" className="round-btn tiny" onClick={()=>{setCategories(prev=>prev.filter(x=>x.id!==c.id)); if(user) pushCategoryDelete(c.cloudId, c.id)}} radius={10} bevelDepth={6} scale={14}>
                        <Trash2 size={14}/>
                      </LiquidGlass>
                    </div>
                  ))}
                  <div className="add-category">
                    <input placeholder="New category name" value={newCategory} onChange={e=>setNewCategory(e.target.value)}/>
                    <LiquidGlass as="button" className="soft-btn" onClick={()=>{if(newCategory.trim()){handleAddCategory(newCategory.trim());setNewCategory('');setNewSub('')}}} radius={999} bevelDepth={8} scale={20}><Plus size={15}/> Add</LiquidGlass>
                  </div>
                  <input className="sub-add" placeholder="Optional first subcategory" value={newSub} onChange={e=>setNewSub(e.target.value)}/>
                </div>
              </div>

              <div className="setting-row">
                <div>
                  <h3>Cloud synchronization</h3>
                  <p>{user ? (syncStatus === 'offline' ? `Signed in as ${user.email}. Offline — changes are saved locally${syncPendingCount > 0 ? ` (${syncPendingCount} pending)` : ''} and will sync automatically when reconnected.` : `Signed in as ${user.email}. Synchronized with Supabase.`) : isConfigured ? 'Not signed in. Running in local mode.' : 'Supabase credentials not configured in .env.local.'}</p>
                </div>
                <div className="export-actions">
                  {user ? (
                    <>
                      <LiquidGlass as="button" className="soft-btn" onClick={()=>setShowMigration(true)} radius={999} bevelDepth={8} scale={22}>
                        <Upload size={16}/> Import browser data
                      </LiquidGlass>
                      <LiquidGlass as="button" className="soft-btn" onClick={signOut} radius={999} bevelDepth={8} scale={22}>
                        <LogOut size={16}/> Sign out
                      </LiquidGlass>
                    </>
                  ) : isConfigured ? (
                    <LiquidGlass as="button" className="primary-btn" onClick={()=>setLocalModeOverride(false)} radius={999} bevelDepth={8} scale={22}>
                      <LogIn size={16}/> Sign in to cloud
                    </LiquidGlass>
                  ) : null}
                </div>
              </div>

              <div className="setting-row">
                <div><h3>Your data</h3><p>Download a complete copy of your session history.</p></div>
                <div className="export-actions">
                  <LiquidGlass as="button" className="soft-btn" onClick={exportCSV} radius={999} bevelDepth={8} scale={22}><Download size={16}/> Export CSV</LiquidGlass>
                  <LiquidGlass as="button" className="soft-btn" onClick={exportJSON} radius={999} bevelDepth={8} scale={22}><Download size={16}/> Export JSON</LiquidGlass>
                </div>
              </div>
            </div>

            <div className="panel settings-panel focus-settings-panel" aria-label="Focus Sessions settings">
              <div className="focus-settings-header">
                <div className="focus-settings-header-top">
                  <div>
                    <div className="eyebrow">FOCUS SESSIONS</div>
                    <h2>Flexible Time Management</h2>
                  </div>
                  <button
                    type="button"
                    className="whats-new-link-btn focus-whats-new-btn"
                    onClick={() => {
                      setWhatsNewPaused(false)
                      setWhatsNewOpen(true)
                    }}
                  >
                    <Sparkles size={13} /> What&apos;s new
                  </button>
                </div>
                <p>Configure extension controls for Focus Sessions and Timers, unused focus time handling, and independent phase reminders.</p>
              </div>

              <div className="setting-row focus-setting-stack">
                <div className="focus-setting-row-top">
                  <div>
                    <h3>Show extension controls when remaining time is below</h3>
                    <p>Extension options (+1m, +5m, +10m, Custom) appear on Focus Sessions and Timers inside this remaining-time threshold.</p>
                  </div>
                  <div className="segmented focus-threshold-segmented">
                    {EXTENSION_THRESHOLD_PRESETS.map(mins => {
                      const activePreset = !thresholdCustomMode && focusPrefs.extensionThresholdMinutes === mins
                      return (
                        <LiquidGlass
                          as="button"
                          key={mins}
                          className={activePreset ? 'selected' : ''}
                          onClick={() => {
                            setThresholdCustomMode(false)
                            setThresholdError(null)
                            setThresholdCustomInput(String(mins))
                            setFocusPrefs(prev => ({ ...prev, extensionThresholdMinutes: mins }))
                          }}
                          radius={999}
                          bevelDepth={8}
                          scale={18}
                        >
                          {mins}m
                        </LiquidGlass>
                      )
                    })}
                    <LiquidGlass
                      as="button"
                      className={thresholdCustomMode ? 'selected' : ''}
                      onClick={() => {
                        setThresholdCustomMode(true)
                        setThresholdError(null)
                        setThresholdCustomInput(String(focusPrefs.extensionThresholdMinutes))
                      }}
                      radius={999}
                      bevelDepth={8}
                      scale={18}
                    >
                      Custom
                    </LiquidGlass>
                  </div>
                </div>
                {thresholdCustomMode && (
                  <form
                    className="focus-threshold-custom-row"
                    onSubmit={e => {
                      e.preventDefault()
                      const check = validateExtensionThresholdMinutes(thresholdCustomInput)
                      if (!check.valid || check.minutes === undefined) {
                        setThresholdError(check.error || 'Enter a valid number of minutes.')
                        return
                      }
                      setThresholdError(null)
                      setFocusPrefs(prev => ({ ...prev, extensionThresholdMinutes: check.minutes! }))
                    }}
                  >
                    <label className="focus-threshold-custom-label">
                      <span>Custom threshold</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        aria-label="Custom extension threshold in minutes"
                        value={thresholdCustomInput}
                        onChange={e => {
                          setThresholdCustomInput(e.target.value)
                          if (thresholdError) setThresholdError(null)
                        }}
                        placeholder="10"
                      />
                      <span className="config-unit">min</span>
                    </label>
                    <LiquidGlass as="button" type="submit" className="soft-btn focus-threshold-apply" radius={999} bevelDepth={6} scale={16}>
                      Apply
                    </LiquidGlass>
                    {thresholdError && <span className="focus-inline-error" role="alert">{thresholdError}</span>}
                  </form>
                )}
              </div>

              <div className="setting-row focus-setting-stack">
                <div>
                  <h3>Unused Focus Time</h3>
                  <p>Choose what happens to remaining planned minutes when you use "Take Break Now" early.</p>
                </div>
                <div className="focus-policy-grid" role="radiogroup" aria-label="Unused focus time policy">
                  {([
                    { id: 'ask', title: 'Ask me every time', desc: 'Choose each time a focus block ends early (Default)' },
                    { id: 'carry', title: 'Carry into next focus session', desc: 'Add all unused planned minutes to the next focus block' },
                    { id: 'distribute', title: 'Distribute across remaining focus sessions', desc: 'Divide unused minutes evenly across remaining focus blocks' },
                    { id: 'discard', title: 'Discard unused time', desc: 'Leave upcoming blocks unchanged and log unused minutes' },
                  ] as const).map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      role="radio"
                      aria-checked={focusPrefs.unusedFocusPolicy === opt.id}
                      className={`focus-policy-card ${focusPrefs.unusedFocusPolicy === opt.id ? 'selected' : ''}`}
                      onClick={() => setFocusPrefs(prev => ({ ...prev, unusedFocusPolicy: opt.id }))}
                    >
                      <div className="focus-policy-card-head">
                        <b>{opt.title}</b>
                        {focusPrefs.unusedFocusPolicy === opt.id && <Check size={14} className="focus-policy-check" />}
                      </div>
                      <span>{opt.desc}</span>
                    </button>
                  ))}
                </div>
              </div>

              <FocusReminderSettingBlock
                title="Remind me before focus ends"
                subtitle="Alert before an active focus block finishes so you can save your work."
                config={focusPrefs.focusReminder}
                minutesText={focusReminderInput}
                onMinutesTextChange={(val) => {
                  setFocusReminderInput(val)
                  const check = validateReminderMinutes(val)
                  if (check.valid && check.minutes !== undefined) {
                    setFocusPrefs(prev => ({
                      ...prev,
                      focusReminder: { ...prev.focusReminder, offsetSeconds: check.minutes! * 60 },
                    }))
                  }
                }}
                onMinutesBlur={() => {
                  const check = validateReminderMinutes(focusReminderInput)
                  if (!check.valid) {
                    setFocusReminderInput(String(Math.max(1, Math.round(focusPrefs.focusReminder.offsetSeconds / 60))))
                  }
                }}
                onToggle={(enabled) => setFocusPrefs(prev => ({
                  ...prev,
                  focusReminder: { ...prev.focusReminder, enabled },
                }))}
                onSoundChange={(sound) => setFocusPrefs(prev => ({
                  ...prev,
                  focusReminder: { ...prev.focusReminder, sound },
                }))}
                onVolumeChange={(volume) => setFocusPrefs(prev => ({
                  ...prev,
                  focusReminder: { ...prev.focusReminder, volume },
                }))}
                onPreview={() => {
                  markAudioUserInteraction()
                  playChronoSound(focusPrefs.focusReminder.sound, {
                    volume: focusPrefs.focusReminder.volume,
                    userInitiated: true,
                  })
                }}
              />

              <FocusReminderSettingBlock
                title="Remind me before break ends"
                subtitle="Alert before a short or long break ends so you can get ready to focus."
                config={focusPrefs.breakReminder}
                minutesText={breakReminderInput}
                onMinutesTextChange={(val) => {
                  setBreakReminderInput(val)
                  const check = validateReminderMinutes(val)
                  if (check.valid && check.minutes !== undefined) {
                    setFocusPrefs(prev => ({
                      ...prev,
                      breakReminder: { ...prev.breakReminder, offsetSeconds: check.minutes! * 60 },
                    }))
                  }
                }}
                onMinutesBlur={() => {
                  const check = validateReminderMinutes(breakReminderInput)
                  if (!check.valid) {
                    setBreakReminderInput(String(Math.max(1, Math.round(focusPrefs.breakReminder.offsetSeconds / 60))))
                  }
                }}
                onToggle={(enabled) => setFocusPrefs(prev => ({
                  ...prev,
                  breakReminder: { ...prev.breakReminder, enabled },
                }))}
                onSoundChange={(sound) => setFocusPrefs(prev => ({
                  ...prev,
                  breakReminder: { ...prev.breakReminder, sound },
                }))}
                onVolumeChange={(volume) => setFocusPrefs(prev => ({
                  ...prev,
                  breakReminder: { ...prev.breakReminder, volume },
                }))}
                onPreview={() => {
                  markAudioUserInteraction()
                  playChronoSound(focusPrefs.breakReminder.sound, {
                    volume: focusPrefs.breakReminder.volume,
                    userInitiated: true,
                  })
                }}
              />
            </div>

            <div className="privacy-note">
              <Sparkles size={17}/>
              <span>{user ? 'Your records are stored securely in Supabase PostgreSQL with strict Row Level Security. Only you can view or modify them.' : 'You are currently using Chrono in local mode. All records remain safe in your browser.'}</span>
            </div>
          </div>
        )}
      </main>

      {/* Category assign modal (with optional notes) */}
      {assignOpen && (
        <div className="modal-backdrop">
          <div className="modal">
            <LiquidGlass as="button" className="modal-close" onClick={closeAssignModal} radius={999} bevelDepth={8} scale={18}><X size={18}/></LiquidGlass>
            <div className="modal-icon"><Clock3 size={20}/></div>
            <h2>Session completed</h2>
            <p>Your session is safely saved! You can assign a category and notes below, or keep it uncategorized.</p>
            <label>Category<CustomSelect value={selectedCategory} onChange={v=>{setSelectedCategory(v);setSelectedSub('')}} placeholder="No category" options={categories.map(c=>({value:c.id,label:c.name}))} onAdd={name=>{const id=handleAddCategory(name);if(id){setSelectedCategory(id);setSelectedSub('')}}} addLabel="Add new category"/></label>
            <label>Subcategory<CustomSelect value={selectedSub} onChange={setSelectedSub} placeholder="Optional" disabled={!currentCategory} options={(currentCategory?.subs||[]).map(s=>({value:s,label:s}))} onAdd={currentCategory?name=>handleAddSubcategory(currentCategory.id,name):undefined} addLabel="Add new subcategory"/></label>
            <label style={{display:'flex',flexDirection:'column',gap:'6px',fontSize:'11px',fontWeight:600,textTransform:'uppercase',color:'var(--text-muted)'}}>
              Notes (optional)
              <input type="text" placeholder="What did you accomplish?" value={pendingNotes} onChange={e=>setPendingNotes(e.target.value)} style={{height:'38px',padding:'0 12px',borderRadius:'var(--radius-md)',border:'1px solid var(--btn-glass-border)',background:'var(--surface-interactive)',color:'var(--text-primary)'}}/>
            </label>
            <div className="modal-actions" style={{display:'flex',gap:'10px',marginTop:'18px'}}>
              <LiquidGlass as="button" className="soft-btn" onClick={closeAssignModal} radius={999} bevelDepth={8} scale={18}>Keep uncategorized</LiquidGlass>
              <LiquidGlass as="button" className="primary-btn" onClick={savePending} radius={999} bevelDepth={12} scale={32}>Save details <Check size={16}/></LiquidGlass>
            </div>
          </div>
        </div>
      )}

      {/* Manual session modal (with optional notes) */}
      {manualOpen && (
        <div className="modal-backdrop">
          <div className="modal">
            <LiquidGlass as="button" className="modal-close" onClick={()=>setManualOpen(false)} radius={999} bevelDepth={8} scale={18}><X size={18}/></LiquidGlass>
            <div className="modal-icon"><Clock3 size={20}/></div>
            <h2>Add time from the past</h2>
            <p>Forgot to start the clock? No worries.</p>
            <label>Date<input type="date" value={manualDate} onChange={e=>setManualDate(e.target.value)}/></label>
            <div className="form-two">
              <label>From<input type="time" value={manualStart} onChange={e=>setManualStart(e.target.value)}/></label>
              <label>To<input type="time" value={manualEnd} onChange={e=>setManualEnd(e.target.value)}/></label>
            </div>
            <label>Category<CustomSelect value={manualCat} onChange={v=>{setManualCat(v);setManualSub('')}} placeholder="No category" options={categories.map(c=>({value:c.id,label:c.name}))} onAdd={name=>{const id=handleAddCategory(name);if(id){setManualCat(id);setManualSub('')}}} addLabel="Add new category"/></label>
            <label>Subcategory<CustomSelect value={manualSub} onChange={setManualSub} placeholder="Optional" disabled={!categories.find(c=>c.id===manualCat)} options={(categories.find(c=>c.id===manualCat)?.subs||[]).map(s=>({value:s,label:s}))} onAdd={manualCat?name=>handleAddSubcategory(manualCat,name):undefined} addLabel="Add new subcategory"/></label>
            <label style={{display:'flex',flexDirection:'column',gap:'6px',fontSize:'11px',fontWeight:600,textTransform:'uppercase',color:'var(--text-muted)'}}>
              Notes (optional)
              <input type="text" placeholder="Session details..." value={manualNotes} onChange={e=>setManualNotes(e.target.value)} style={{height:'38px',padding:'0 12px',borderRadius:'var(--radius-md)',border:'1px solid var(--btn-glass-border)',background:'var(--surface-interactive)',color:'var(--text-primary)'}}/>
            </label>
            <LiquidGlass as="button" className="primary-btn full" onClick={addManual} radius={999} bevelDepth={12} scale={32}>Add to history <Check size={16}/></LiquidGlass>
          </div>
        </div>
      )}

      {/* Migration modal */}
      {showMigration && !migrationDismissed && readLocalData() && (
        <MigrationModal
          localData={readLocalData()!}
          onDone={() => { setShowMigration(false); setMigrationDismissed(true) }}
          onSkip={() => { setShowMigration(false); setMigrationDismissed(true) }}
        />
      )}

      {/* Immersive Fullscreen Overlay */}
      {isImmersive && (
        <div
          className={`immersive-overlay ${!immersiveControlsVisible ? 'controls-hidden' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-label="Immersive clock"
          onClick={() => revealControls()}
        >
          <header className="immersive-topbar immersive-autohide">
            <div className="immersive-badges">
              <span className="immersive-badge">
                {clockMode === 'focus' || activeFocus ? (
                  <>
                    <Target size={14}/>
                    <span>
                      {activeFocus
                        ? `${activeFocus.currentPhase === 'focus' ? 'FOCUS' : activeFocus.currentPhase === 'short_break' ? 'SHORT BREAK' : 'LONG BREAK'} · CYCLE ${activeFocus.currentCycle}/${activeFocus.config.totalCycles}`
                        : 'FOCUS SESSION'}
                    </span>
                  </>
                ) : active ? (
                  active.mode === 'stopwatch' ? <Clock3 size={14}/> : <Timer size={14}/>
                ) : (
                  clockMode === 'stopwatch' ? <Clock3 size={14}/> : <Timer size={14}/>
                )}
                {clockMode !== 'focus' && !activeFocus && (
                  <span>
                    {active ? active.mode.toUpperCase() : clockMode.toUpperCase()}
                  </span>
                )}
              </span>

              {(() => {
                const catId = activeFocus?.category || active?.category || selectedCategory
                const cat = categories.find(c => c.id === catId)
                const sub = activeFocus?.subcategory || active?.subcategory || selectedSub
                if (!cat) return null
                return (
                  <span className="immersive-badge">
                    <i style={{ background: cat.color }}/>
                    <span>{cat.name}{sub ? ` · ${sub}` : ''}</span>
                  </span>
                )
              })()}
            </div>

            <div className="immersive-top-actions">
              <LiquidGlass
                as="button"
                className="round-btn"
                onClick={exitImmersive}
                title="Exit full-screen (Esc)"
                radius={999}
                bevelDepth={8}
                scale={18}
              >
                <Minimize2 size={16}/>
              </LiquidGlass>
            </div>
          </header>

          <main className="immersive-center">
            <div className="immersive-ring-container">
              {((active?.mode === 'timer') || (!active && clockMode === 'timer') || (clockMode === 'focus')) && (
                <svg className="immersive-progress-svg" viewBox="0 0 460 460" aria-hidden="true">
                  <circle className="immersive-ring-track" cx="230" cy="230" r="210" />
                  <circle
                    className="immersive-ring-progress"
                    cx="230"
                    cy="230"
                    r="210"
                    strokeDasharray={1319.47}
                    strokeDashoffset={
                      1319.47 * (1 - (
                        clockMode === 'focus'
                          ? (activeFocus
                              ? Math.min(1, Math.max(0, getPhaseRemainingTime(activeFocus, now) / Math.max(1, activeFocus.phaseDuration)))
                              : 1)
                          : (active?.duration
                              ? Math.min(1, Math.max(0, elapsed / active.duration))
                              : 1)
                      ))
                    }
                  />
                </svg>
              )}

              <div className="immersive-clock-content">
                <div className={`immersive-status ${completedTimer && !active && clockMode !== 'focus' ? 'overdue' : ''}`}>
                  {clockMode === 'focus' ? (
                    activeFocus ? (
                      activeFocus.status === 'completed' ? 'FOCUS SESSION COMPLETE' :
                      activeFocus.status === 'paused' ? 'PAUSED' :
                      activeFocus.currentPhase === 'focus' ? 'FOCUS IN PROGRESS' :
                      activeFocus.currentPhase === 'short_break' ? 'SHORT BREAK TIME' : 'LONG BREAK TIME'
                    ) : 'READY TO FOCUS'
                  ) : active ? (
                    active.status === 'running' ? 'IN PROGRESS' : 'PAUSED'
                  ) : completedTimer ? (
                    `${Math.max(1, Math.round(completedTimer.duration / 60))} MIN TIMER OVER`
                  ) : clockMode === 'stopwatch' ? (
                    'READY WHEN YOU ARE'
                  ) : (
                    'READY TO FOCUS'
                  )}
                </div>

                <div className={`immersive-digits clock-style-${clockStyle}`}>
                  {clockMode === 'focus' ? (
                    activeFocus ? (
                      fmt(getPhaseRemainingTime(activeFocus, now))
                    ) : (
                      fmt(Math.max(0, focusConfig.focusDuration))
                    )
                  ) : active ? (
                    active.mode === 'stopwatch' ? fmtHms(elapsed) : fmt(elapsed)
                  ) : completedTimer ? (
                    `-${fmt(Math.max(0, Math.floor((now - completedTimer.finishedAt) / 1000)))}`
                  ) : clockMode === 'stopwatch' ? (
                    '00:00:00'
                  ) : (
                    fmt(Math.max(0, Number(timerInput || 0) * 60))
                  )}
                </div>
              </div>
            </div>

            <div className="immersive-controls-anchor immersive-autohide">
              <div className="immersive-controls">
                {clockMode === 'focus' ? (
                  !activeFocus ? (
                    <LiquidGlass
                      as="button"
                      className="primary-btn clock-start"
                      onClick={startFocus}
                      radius={999}
                      bevelDepth={12}
                      scale={32}
                    >
                      <Play size={17} fill="currentColor"/> Start focus session
                    </LiquidGlass>
                  ) : activeFocus.status === 'completed' ? (
                    <LiquidGlass
                      as="button"
                      className="primary-btn"
                      onClick={resetFocusToSetup}
                      radius={999}
                      bevelDepth={12}
                      scale={24}
                    >
                      <Check size={16}/> Back to setup
                    </LiquidGlass>
                  ) : (
                    <>
                      <LiquidGlass
                        as="button"
                        className="primary-btn clock-start"
                        onClick={activeFocus.status === 'running' ? pauseFocus : resumeFocus}
                        radius={999}
                        bevelDepth={12}
                        scale={32}
                      >
                        {activeFocus.status === 'running' ? <Pause size={17}/> : <Play size={17}/>}
                        {activeFocus.status === 'running' ? 'Pause' : 'Resume'}
                      </LiquidGlass>
                      {canTakeBreakNow && (
                        <LiquidGlass
                          as="button"
                          className="soft-btn"
                          onClick={handleTakeBreakNow}
                          radius={999}
                          bevelDepth={10}
                          scale={22}
                        >
                          <Coffee size={16}/> Take Break Now
                        </LiquidGlass>
                      )}
                      {(activeFocus.currentPhase === 'short_break' || activeFocus.currentPhase === 'long_break') && (
                        <LiquidGlass
                          as="button"
                          className="soft-btn"
                          onClick={skipActiveBreak}
                          radius={999}
                          bevelDepth={10}
                          scale={22}
                        >
                          <FastForward size={16}/> End Break Now
                        </LiquidGlass>
                      )}
                      <LiquidGlass
                        as="button"
                        className="soft-btn"
                        onClick={finishFocusSession}
                        radius={999}
                        bevelDepth={10}
                        scale={22}
                      >
                        <Check size={16}/> End session
                      </LiquidGlass>
                      <LiquidGlass
                        as="button"
                        className="round-btn"
                        onClick={discardFocusSession}
                        title="Discard session"
                        radius={999}
                        bevelDepth={10}
                        scale={22}
                      >
                        <RotateCcw size={16}/>
                      </LiquidGlass>
                    </>
                  )
                ) : !active ? (
                  <LiquidGlass
                    as="button"
                    className="primary-btn clock-start"
                    onClick={clockMode === 'stopwatch' ? startStopwatch : startTimer}
                    disabled={clockMode === 'timer' && (!Number(timerInput) || Number(timerInput) <= 0)}
                    radius={999}
                    bevelDepth={12}
                    scale={32}
                  >
                    <Play size={17} fill="currentColor"/> Start {clockMode === 'stopwatch' ? 'stopwatch' : 'timer'}
                  </LiquidGlass>
                ) : (
                  <>
                    <LiquidGlass
                      as="button"
                      className="primary-btn clock-start"
                      onClick={active.status === 'running' ? pause : resume}
                      radius={999}
                      bevelDepth={12}
                      scale={32}
                    >
                      {active.status === 'running' ? <Pause size={17}/> : <Play size={17}/>}
                      {active.status === 'running' ? 'Pause' : 'Resume'}
                    </LiquidGlass>
                    <LiquidGlass
                      as="button"
                      className="soft-btn"
                      onClick={stop}
                      radius={999}
                      bevelDepth={10}
                      scale={22}
                    >
                      <Check size={16}/> Finish
                    </LiquidGlass>
                    <LiquidGlass
                      as="button"
                      className="round-btn"
                      onClick={reset}
                      title="Discard session"
                      radius={999}
                      bevelDepth={10}
                      scale={22}
                    >
                      <RotateCcw size={16}/>
                    </LiquidGlass>
                  </>
                )}
              </div>

              {showExtensionControls && (
                <FocusExtensionDock
                  inImmersive
                  targetLabel={extensionTargetLabel}
                  canExtend={canExtendNow}
                  customOpen={customExtendOpen}
                  customValue={customExtendInput}
                  customError={customExtendError}
                  onQuickExtend={(m) => {
                    revealControls()
                    handleExtendPhase(m)
                  }}
                  onToggleCustom={() => {
                    revealControls()
                    setCustomExtendOpen(prev => !prev)
                    setCustomExtendError(null)
                  }}
                  onCustomValueChange={(val) => {
                    revealControls()
                    setCustomExtendInput(val)
                    if (customExtendError) setCustomExtendError(null)
                  }}
                  onCustomSubmit={() => {
                    revealControls()
                    handleExtendPhase(customExtendInput)
                  }}
                  onCustomCancel={() => {
                    revealControls()
                    setCustomExtendOpen(false)
                    setCustomExtendInput('')
                    setCustomExtendError(null)
                  }}
                />
              )}
            </div>
          </main>

          <footer className="immersive-hints immersive-autohide">
            <span><kbd>Space</kbd> {
              clockMode === 'focus'
                ? (!activeFocus ? 'Start' : activeFocus.status === 'running' ? 'Pause' : 'Resume')
                : (!active ? 'Start' : active.status === 'running' ? 'Pause' : 'Resume')
            }</span>
            <span><kbd>Esc</kbd> Exit full-screen</span>
            {(
              (clockMode === 'focus' && (!activeFocus || activeFocus.status === 'paused')) ||
              (clockMode !== 'focus' && (!active || active.status === 'paused'))
            ) && <span><kbd>R</kbd> {clockMode === 'focus' && activeFocus ? 'Discard' : 'Reset'}</span>}
          </footer>
        </div>
      )}

      {/* Unused Focus Time Allocation Dialog */}
      {allocationModalOpen && pendingAlloc && (
        <div
          className="modal-backdrop allocation-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="unused-focus-modal-title"
          onClick={e => {
            if (e.target === e.currentTarget) {
              setAllocationMinimizedId(pendingAlloc.id)
            }
          }}
        >
          <div className="modal allocation-modal" onClick={e => e.stopPropagation()}>
            <LiquidGlass
              as="button"
              className="modal-close"
              aria-label="Close unused focus time dialog"
              onClick={() => setAllocationMinimizedId(pendingAlloc.id)}
              radius={999}
              bevelDepth={8}
              scale={18}
            >
              <X size={18}/>
            </LiquidGlass>
            <div className="modal-icon"><Clock3 size={20}/></div>
            <h2 id="unused-focus-modal-title">Unused focus time</h2>
            <p>
              You have <b>{formatSecondsFriendly(pendingAlloc.unusedSeconds)}</b> of planned focus time remaining.
              {' '}How would you like to handle it?
            </p>
            <div className="allocation-disclaimer">
              Unused planned time is not counted as actual study time.
            </div>

            {allocationEligibleCycles.length === 0 && (
              <div className="allocation-unavailable-note" role="status">
                There are no remaining focus blocks in this session, so unused time cannot be carried or distributed.
              </div>
            )}

            <div className="allocation-options">
              {(() => {
                const count = allocationEligibleCycles.length
                const carryPreview = count > 0
                  ? `Adds +${formatSecondsFriendly(pendingAlloc.unusedSeconds)} to Cycle ${allocationEligibleCycles[0]} focus.`
                  : 'Unavailable — no upcoming focus blocks.'
                const distPlan = computeUnusedTimeAllocation(pendingAlloc.unusedSeconds, 'distribute', allocationEligibleCycles)
                const distPreview = count === 0
                  ? 'Unavailable — no upcoming focus blocks.'
                  : count === 1
                  ? `Adds +${formatSecondsFriendly(pendingAlloc.unusedSeconds)} to the 1 remaining focus block (Cycle ${allocationEligibleCycles[0]}).`
                  : `Divides across ${count} remaining focus blocks (${formatSecondsFriendly(distPlan.targetCycles[0]?.addedSeconds ?? 0)} per block).`

                return (
                  <>
                    <button
                      type="button"
                      className="allocation-option-btn"
                      disabled={count === 0}
                      onClick={() => handleResolveAllocation(pendingAlloc.id, 'carry')}
                    >
                      <b>Carry into next focus session</b>
                      <span>{carryPreview}</span>
                    </button>
                    <button
                      type="button"
                      className="allocation-option-btn"
                      disabled={count === 0}
                      onClick={() => handleResolveAllocation(pendingAlloc.id, 'distribute')}
                    >
                      <b>Distribute across remaining focus sessions</b>
                      <span>{distPreview}</span>
                    </button>
                    <button
                      type="button"
                      className="allocation-option-btn"
                      onClick={() => handleResolveAllocation(pendingAlloc.id, 'discard')}
                    >
                      <b>Discard unused time</b>
                      <span>Keeps remaining blocks unchanged and records {formatSecondsFriendly(pendingAlloc.unusedSeconds)} as discarded.</span>
                    </button>
                  </>
                )
              })()}
            </div>

            <label className="focus-toggle-label allocation-remember">
              <input
                type="checkbox"
                checked={rememberAllocationChoice}
                onChange={e => setRememberAllocationChoice(e.target.checked)}
              />
              <span>Remember this choice as my default</span>
            </label>
          </div>
        </div>
      )}

      {/* Small Temporary Current Version Summary Popup */}
      {whatsNewOpen && !isImmersive && (
        <aside
          className={`whats-new-region ${toast ? 'has-toast' : ''}`}
          aria-label="What's new in Chrono v2"
          onMouseEnter={() => setWhatsNewPaused(true)}
          onMouseLeave={() => setWhatsNewPaused(false)}
          onFocus={() => setWhatsNewPaused(true)}
          onBlur={() => setWhatsNewPaused(false)}
        >
          <div className="whats-new-popup">
            <div className="whats-new-head">
              <div className="whats-new-head-left">
                <span className="whats-new-badge">
                  <Sparkles size={11} />
                  <span>V2</span>
                </span>
                <b className="whats-new-title">Flexible Time Management</b>
              </div>
              <button
                type="button"
                className="chrono-toast-close"
                onClick={dismissWhatsNew}
                aria-label="Close version summary"
              >
                <X size={14} />
              </button>
            </div>
            <ul className="whats-new-list">
              <li><b>Extend Time:</b> +1m, +5m, +10m &amp; custom on Focus, Break &amp; Timer.</li>
              <li><b>Early Transitions:</b> End Focus/Break early &amp; reuse unused time.</li>
              <li><b>Phase Reminders:</b> Separate Focus &amp; Break alerts &amp; sounds.</li>
            </ul>
            <div className="whats-new-actions">
              <button
                type="button"
                className="whats-new-link-btn"
                onClick={() => {
                  dismissWhatsNew()
                  navigateTo('settings')
                  window.setTimeout(() => {
                    document.querySelector('.focus-settings-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                  }, 140)
                }}
              >
                <Settings size={13} /> Open Settings
              </button>
              <button
                type="button"
                className="focus-ext-submit whats-new-gotit-btn"
                onClick={dismissWhatsNew}
              >
                Determine
              </button>
            </div>
          </div>
        </aside>
      )}

      {/* Unobtrusive Transition Reminder & Status Toast */}
      {toast && (
        <div className="chrono-toast-region" role="status" aria-live="polite">
          <div className={`chrono-toast tone-${toast.tone}`}>
            <div className="chrono-toast-icon">
              <Bell size={16} />
            </div>
            <div className="chrono-toast-body">
              <b>{toast.title}</b>
              <span>{toast.message}</span>
            </div>
            <button
              type="button"
              className="chrono-toast-close"
              onClick={dismissToast}
              aria-label="Dismiss notification"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ── Sub-components (CustomSelect, PageTitle, Stat, Empty, SessionRow, HourlyChart, CalendarGrid) ──

type SelectOption = { value: string; label: string }
function CustomSelect({
  value,
  onChange,
  options,
  placeholder = "Select an option",
  disabled = false,
  onAdd,
  addLabel = "Add new category"
}: {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  placeholder?: string;
  disabled?: boolean;
  onAdd?: (name: string) => void;
  addLabel?: string;
}) {
  const [open, setOpen] = useState(false)
  const [isCreating, setIsCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const root = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    if (!open) { setIsCreating(false); setNewName(''); return }
    const close = (event: MouseEvent) => { if (root.current && !root.current.contains(event.target as Node)) setOpen(false) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { if (isCreating) { setIsCreating(false); setNewName('') } else setOpen(false) } }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', close); document.removeEventListener('keydown', key) }
  }, [open, isCreating])

  useEffect(() => { if (isCreating) inputRef.current?.focus() }, [isCreating])

  const handleCreate = () => {
    const trimmed = newName.trim()
    if (!trimmed || !onAdd) return
    onAdd(trimmed); setNewName(''); setIsCreating(false); setOpen(false)
  }

  const selected = options.find(option => option.value === value)

  return (
    <div className={`custom-select ${open ? 'is-open' : ''}`} ref={root}>
      <LiquidGlass as="button" type="button" className="custom-select-trigger" disabled={disabled} aria-haspopup="listbox" aria-expanded={open} onClick={() => setOpen(v => !v)} radius={14} bevelDepth={8} scale={24}>
        <span>{selected?.label || placeholder}</span>
        <ChevronDown size={15} />
      </LiquidGlass>
      {open && !disabled && (
        <LiquidGlass className="custom-select-menu" role="listbox" radius={18} bevelDepth={12} scale={36} aberration={3} frost={0.3}>
          {options.map(option => (
            <LiquidGlass as="button" type="button" role="option" aria-selected={option.value === value} className={`custom-select-option ${option.value === value ? 'selected' : ''}`} key={option.value} onClick={() => { onChange(option.value); setOpen(false) }} radius={10} bevelDepth={6} scale={16}>
              {option.label}
              {option.value === value && <Check size={14} />}
            </LiquidGlass>
          ))}
          {options.length === 0 && <div className="custom-select-empty">No options yet</div>}
          {onAdd && (
            <>
              <div className="custom-select-divider" />
              {isCreating ? (
                <div className="custom-select-create-row" onClick={e => e.stopPropagation()}>
                  <input ref={inputRef} type="text" className="custom-select-create-input" placeholder="Enter name..." value={newName} onChange={e => setNewName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); handleCreate() } }}/>
                  <LiquidGlass as="button" type="button" className="custom-select-create-submit" onClick={handleCreate} title="Confirm" radius={8} bevelDepth={5} scale={14}><Check size={13} /></LiquidGlass>
                  <LiquidGlass as="button" type="button" className="custom-select-create-cancel" onClick={() => { setIsCreating(false); setNewName('') }} title="Cancel" radius={8} bevelDepth={5} scale={14}><X size={13} /></LiquidGlass>
                </div>
              ) : (
                <LiquidGlass as="button" type="button" className="custom-select-add-btn" onClick={e => { e.stopPropagation(); setIsCreating(true) }} radius={10} bevelDepth={6} scale={18}>
                  <Plus size={14} /><span>{addLabel}</span>
                </LiquidGlass>
              )}
            </>
          )}
        </LiquidGlass>
      )}
    </div>
  )
}

const PageTitle = memo(function PageTitle({eyebrow,title,subtitle}:{eyebrow:string;title:string;subtitle:string}){return <div className="page-title"><div className="eyebrow">{eyebrow}</div><h1>{title}</h1><p>{subtitle}</p></div>})
const Stat = memo(function Stat({label,value,note}:{label:string;value:string;note:string}){return <div className="summary-card"><div className="summary-top"><span>{label.toUpperCase()}</span><span className="summary-emoji">✿</span></div><div className="summary-value">{value}</div><div className="summary-foot">{note}</div></div>})
const Empty = memo(function Empty({text}:{text:string}){return <div className="empty-state"><span>☁</span><p>{text}</p></div>})

const SessionRow = memo(function SessionRow({session,categories,editable=false,onDelete}:{session:Session;categories:Category[];editable?:boolean;onDelete?:()=>void}){
  const cat=categories.find(c=>c.id===session.category)
  const isBreak = isSessionBreak(session, categories)
  const dotColor = isBreak ? '#34D399' : (cat?.color || 'var(--accent-primary)')
  const title = isBreak
    ? `Break${session.subcategory && session.subcategory !== 'Break' ? ` · ${session.subcategory}` : ''}`
    : `${cat?.name||'Uncategorized'}${session.subcategory?` · ${session.subcategory}`:''}`

  const extMins = session.focusMetadata?.extendedDuration
    ? Math.round(session.focusMetadata.extendedDuration / 60)
    : 0
  const showExtMeta = extMins > 0 && !(session.notes || '').includes('extended')

  return (
    <div className="session-row">
      <div className="session-dot" style={{background: dotColor}}/>
      <div className="session-info">
        <b>{title}</b>
        <span>{prettyDate(session.start)} · {timeLabel(session.start)} – {timeLabel(session.end)}{showExtMeta ? ` · +${extMins}m extended` : ''}</span>
        {session.notes && <span className="session-notes">“{session.notes}”</span>}
      </div>
      <div className="session-duration">{durationLabel(session.duration)}</div>
      {editable&&<LiquidGlass as="button" className="round-btn tiny" onClick={onDelete} title="Delete session" radius={10} bevelDepth={6} scale={14}><Trash2 size={14}/></LiquidGlass>}
    </div>
  )
})

const HourlyChart = memo(function HourlyChart({
  sessions,
  categories = [],
  now,
  dayStartHour = 0,
}: {
  sessions: InsightsSessionInput[]
  categories?: Category[]
  now: number
  dayStartHour?: number
}) {
  const bars = useMemo(() => {
    const series = buildInsights24hSeries({
      sessions,
      categories,
      now,
      dayStartHour,
      range: 'today',
    })
    return series.hourTotals.map((total, hour) => ({ hour, total }))
  }, [sessions, categories, now, dayStartHour])

  const max = Math.max(1, ...bars.map(b => b.total))
  return (
    <div className="hour-chart">
      <div className="bars bars-24">
        {bars.map(b => {
          const hourLabel = b.hour % 12 || 12
          const ampm = b.hour < 12 ? 'AM' : 'PM'
          const shortAmpm = b.hour < 12 ? 'a' : 'p'
          const isDayStart = b.hour === ((dayStartHour % 24) + 24) % 24
          const label = b.hour % 6 === 0 ? `${hourLabel}${shortAmpm}` : '\u00A0'
          return (
            <div className={`bar-column ${isDayStart ? 'is-day-start' : ''}`} key={b.hour}>
              <div className="bar-wrap">
                <div
                  className="bar"
                  style={{ height: `${b.total ? Math.max(5, (b.total / max) * 100) : 2}%`, opacity: b.total ? 1 : 0.22 }}
                  title={`${hourLabel}:00 ${ampm}${isDayStart ? ' (Day starts)' : ''} · ${durationLabel(b.total)}`}
                />
              </div>
              <span>{label}</span>
            </div>
          )
        })}
      </div>
      <div className="chart-caption">
        <span><i /> Tracked today</span>
        <span>24h · Day starts {formatHour12(dayStartHour, true)}</span>
      </div>
    </div>
  )
})

const CalendarGrid = memo(function CalendarGrid({
  month,
  sessions,
  categories,
  dayStartHour = 0,
  weekStartsOn = 'monday',
}: {
  month: Date
  sessions: Session[]
  categories: Category[]
  dayStartHour?: number
  weekStartsOn?: WeekStartPreference
}) {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const offset = weekStartsOn === 'sunday' ? first.getDay() : (first.getDay() + 6) % 7;
  const days = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const weekdays = weekStartsOn === 'sunday' ? ['S','M','T','W','T','F','S'] : ['M','T','W','T','F','S','S'];

  const totals = useMemo(() => {
    const y = month.getFullYear();
    const m = month.getMonth();
    const studySessions = sessions.filter(s => !isSessionBreak(s, categories));
    return Array.from({ length: days }, (_, i) => {
      const dayNum = i + 1;
      const range = getDayBoundaryRange(new Date(y, m, dayNum), dayStartHour);
      return studySessions.reduce((acc, s) => acc + getSessionDayOverlap(s, range.start, range.end), 0);
    });
  }, [month, sessions, categories, days, dayStartHour]);

  const max = Math.max(1, ...totals);

  const [hoveredDay, setHoveredDay] = useState<number | null>(null);
  const [pinnedDay, setPinnedDay] = useState<number | null>(null);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);

  const activeDay = pinnedDay ?? hoveredDay;

  const handleDayEnter = (dayNum: number, el: HTMLElement) => {
    if (pinnedDay !== null) return;
    setHoveredDay(dayNum);
    setAnchorRect(el.getBoundingClientRect());
  };

  const handleDayLeave = () => {
    if (pinnedDay !== null) return;
    setHoveredDay(null);
    setAnchorRect(null);
  };

  const handleDayClick = (dayNum: number, el: HTMLElement) => {
    if (pinnedDay === dayNum) {
      setPinnedDay(null);
      setHoveredDay(null);
      setAnchorRect(null);
    } else {
      setPinnedDay(dayNum);
      setHoveredDay(null);
      setAnchorRect(el.getBoundingClientRect());
    }
  };

  // Close popup on Escape
  useEffect(() => {
    if (!activeDay) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPinnedDay(null);
        setHoveredDay(null);
        setAnchorRect(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [activeDay]);

  // Close pinned popup on outside click
  useEffect(() => {
    if (pinnedDay === null) return;
    const handleOutsideClick = (e: MouseEvent | TouchEvent) => {
      if (popupRef.current && !popupRef.current.contains(e.target as Node)) {
        setPinnedDay(null);
        setHoveredDay(null);
        setAnchorRect(null);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick, true);
    document.addEventListener('touchstart', handleOutsideClick, true);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick, true);
      document.removeEventListener('touchstart', handleOutsideClick, true);
    };
  }, [pinnedDay]);

  // Update anchor position on scroll/resize
  useEffect(() => {
    if (!activeDay) return;
    const updatePosition = () => {
      const activeEl = document.querySelector(`[data-day-cell="${activeDay}"]`);
      if (activeEl) {
        setAnchorRect(activeEl.getBoundingClientRect());
      }
    };
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [activeDay]);

  const popupPosition = useMemo(() => {
    if (!anchorRect) return null;
    const width = 260;
    const height = popupRef.current?.offsetHeight || 180;
    const pad = 12;

    let left = anchorRect.left + (anchorRect.width / 2) - (width / 2);
    if (left < pad) left = pad;
    if (left + width > window.innerWidth - pad) {
      left = Math.max(pad, window.innerWidth - width - pad);
    }

    let top = anchorRect.top - height - 10;
    if (top < pad) {
      top = anchorRect.bottom + 10;
    }
    if (top + height > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - height - pad);
    }

    return { top: Math.round(top), left: Math.round(left) };
  }, [anchorRect]);

  const dayDetails = useMemo(() => {
    if (!activeDay) return null;
    return getCalendarDayDetails({
      year: month.getFullYear(),
      month: month.getMonth(),
      day: activeDay,
      dayStartHour,
      sessions,
      categories,
    });
  }, [activeDay, month, dayStartHour, sessions, categories]);

  return (
    <div className="calendar-grid">
      <div className="weekdays">{weekdays.map((d,i)=><span key={i}>{d}</span>)}</div>
      <div className="days">
        {Array.from({length:offset},(_,i)=><span className="day blank" key={`b${i}`}/>)}
        {totals.map((t,i)=>{
          const dayNum = i + 1;
          const isSelected = activeDay === dayNum;
          return (
            <span
              key={i}
              data-day-cell={dayNum}
              className={`day ${t ? 'has-time' : ''} ${isSelected ? 'active-day' : ''}`}
              style={{
                background: t ? `rgba(var(--accent-rgb),${0.18 + 0.72 * t / max})` : undefined,
                color: t && t / max > 0.45 ? '#ffffff' : undefined,
                cursor: 'pointer',
              }}
              onMouseEnter={e => handleDayEnter(dayNum, e.currentTarget)}
              onMouseLeave={handleDayLeave}
              onClick={e => handleDayClick(dayNum, e.currentTarget)}
              title={`${dayNum}: ${durationLabel(t)}`}
            >
              {dayNum}
            </span>
          );
        })}
      </div>

      {dayDetails && popupPosition && createPortal(
        <>
          {pinnedDay !== null && (
            <div
              className="calendar-popup-backdrop"
              onClick={() => {
                setPinnedDay(null);
                setHoveredDay(null);
                setAnchorRect(null);
              }}
              aria-hidden="true"
            />
          )}
          <LiquidGlass
            ref={popupRef as any}
            className={`calendar-date-popup ${pinnedDay !== null ? 'interactive' : ''}`}
            radius={16}
            bevelDepth={10}
            scale={28}
            aberration={2}
            frost={0.3}
            style={{
              top: `${popupPosition.top}px`,
              left: `${popupPosition.left}px`,
            }}
          >
            <div className="cal-popup-date">{dayDetails.fullDate}</div>
            <div className="cal-popup-stats">
              <div><span>Total tracked:</span> <b>{formatDurationHuman(dayDetails.totalTracked)}</b></div>
              <div><span>Study time:</span> <b>{formatDurationHuman(dayDetails.studyTime)}</b></div>
              <div><span>Sessions:</span> <b>{dayDetails.sessionCount}</b></div>
            </div>
            {dayDetails.categoryBreakdown.length > 0 ? (
              <div className="cal-popup-breakdown">
                <div className="cal-popup-breakdown-title">Category breakdown</div>
                {dayDetails.categoryBreakdown.map(cat => (
                  <div key={cat.id} className="cal-popup-cat-row">
                    <div className="cal-popup-cat-header">
                      <span className="cat-label">
                        <i className="cat-dot" style={{ background: cat.color }} />
                        {cat.name}
                      </span>
                      <b>{formatDurationHuman(cat.duration)}</b>
                    </div>
                    {cat.subcategories.length > 0 && (
                      <div className="cal-popup-subs">
                        {cat.subcategories.map(sub => (
                          <div key={sub.name} className="cal-popup-sub-row">
                            <span>{sub.name}</span>
                            <span>{formatDurationHuman(sub.duration)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="cal-popup-empty">No activity recorded for this day</div>
            )}
          </LiquidGlass>
        </>,
        document.body
      )}
    </div>
  );
})

function FocusExtensionDock({
  inImmersive = false,
  targetLabel = 'focus',
  canExtend,
  customOpen,
  customValue,
  customError,
  onQuickExtend,
  onToggleCustom,
  onCustomValueChange,
  onCustomSubmit,
  onCustomCancel,
}: {
  inImmersive?: boolean
  targetLabel?: 'focus' | 'timer'
  canExtend: boolean
  customOpen: boolean
  customValue: string
  customError: string | null
  onQuickExtend: (minutes: number) => void
  onToggleCustom: () => void
  onCustomValueChange: (val: string) => void
  onCustomSubmit: () => void
  onCustomCancel: () => void
}) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  useEffect(() => {
    if (customOpen) {
      inputRef.current?.focus()
    }
  }, [customOpen])

  const presets = [1, 5, 10] as const
  const pauseHint = targetLabel === 'timer' ? 'Resume timer to extend' : 'Resume active phase to extend'
  const ariaLabel = targetLabel === 'timer' ? 'Extend active timer' : 'Extend active phase'

  return (
    <div
      className={`focus-extension-dock ${inImmersive ? 'in-immersive' : ''}`}
      role="group"
      aria-label={ariaLabel}
      onClick={e => e.stopPropagation()}
    >
      <div className="focus-extension-pill">
        <span className="focus-extension-label">Extend</span>
        {presets.map(mins => (
          <button
            key={mins}
            type="button"
            className="focus-ext-btn"
            disabled={!canExtend}
            title={canExtend ? `Add ${mins} ${mins === 1 ? 'minute' : 'minutes'}` : pauseHint}
            onClick={() => onQuickExtend(mins)}
          >
            +{mins}m
          </button>
        ))}
        <button
          type="button"
          className={`focus-ext-btn ${customOpen ? 'active' : ''}`}
          disabled={!canExtend}
          aria-expanded={customOpen}
          title={canExtend ? 'Enter custom extension duration' : pauseHint}
          onClick={onToggleCustom}
        >
          Custom
        </button>
      </div>

      {customOpen && (
        <form
          className="focus-ext-custom-form"
          onSubmit={e => {
            e.preventDefault()
            onCustomSubmit()
          }}
        >
          <input
            ref={inputRef}
            type="text"
            inputMode="numeric"
            aria-label="Custom extension minutes"
            placeholder="min"
            value={customValue}
            disabled={!canExtend}
            onChange={e => onCustomValueChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                onCustomCancel()
              }
            }}
          />
          <span className="focus-ext-unit">min</span>
          <button type="submit" className="focus-ext-submit" disabled={!canExtend}>
            Add
          </button>
          <button type="button" className="focus-ext-cancel" onClick={onCustomCancel} aria-label="Cancel custom extension">
            <X size={13} />
          </button>
          {customError && (
            <div className="focus-ext-error" role="alert">
              {customError}
            </div>
          )}
        </form>
      )}
    </div>
  )
}

function FocusReminderSettingBlock({
  title,
  subtitle,
  config,
  minutesText,
  onMinutesTextChange,
  onMinutesBlur,
  onToggle,
  onSoundChange,
  onVolumeChange,
  onPreview,
}: {
  title: string
  subtitle: string
  config: FocusPreferences['focusReminder']
  minutesText: string
  onMinutesTextChange: (val: string) => void
  onMinutesBlur: () => void
  onToggle: (enabled: boolean) => void
  onSoundChange: (sound: ReminderSoundId) => void
  onVolumeChange: (volume: number) => void
  onPreview: () => void
}) {
  const minCheck = validateReminderMinutes(minutesText)
  const volumePercent = Math.round(config.volume * 100)

  return (
    <div className="setting-row focus-setting-stack">
      <div className="focus-reminder-head">
        <div>
          <h3>{title}</h3>
          <p>{subtitle}</p>
        </div>
        <label className="focus-toggle-label focus-reminder-switch">
          <input
            type="checkbox"
            checked={config.enabled}
            onChange={e => onToggle(e.target.checked)}
          />
          <span>{config.enabled ? 'Enabled' : 'Disabled'}</span>
        </label>
      </div>

      <div className={`focus-reminder-controls ${!config.enabled ? 'is-disabled' : ''}`}>
        <label className="focus-reminder-field">
          <span>Lead time</span>
          <div className="focus-reminder-minutes-wrap">
            <input
              type="text"
              inputMode="numeric"
              aria-label={`${title} minutes before end`}
              value={minutesText}
              disabled={!config.enabled}
              onChange={e => onMinutesTextChange(e.target.value)}
              onBlur={onMinutesBlur}
            />
            <span className="config-unit">min before end</span>
          </div>
          {!minCheck.valid && config.enabled && (
            <span className="focus-inline-error" role="alert">{minCheck.error}</span>
          )}
        </label>

        <div className="focus-reminder-field">
          <span>Notification sound</span>
          <div className="focus-reminder-sound-row">
            <CustomSelect
              value={config.sound}
              disabled={!config.enabled}
              onChange={v => onSoundChange(v as ReminderSoundId)}
              options={REMINDER_SOUND_OPTIONS.map(s => ({ value: s.id, label: s.label }))}
            />
            <LiquidGlass
              as="button"
              type="button"
              className="soft-btn focus-preview-btn"
              disabled={!config.enabled}
              onClick={onPreview}
              title={`Preview ${title.toLowerCase()} sound`}
              radius={999}
              bevelDepth={6}
              scale={16}
            >
              <Volume2 size={14} /> Preview
            </LiquidGlass>
          </div>
        </div>

        <label className="focus-reminder-field">
          <span>Volume ({volumePercent}%)</span>
          <div className="focus-reminder-volume-wrap">
            <input
              type="range"
              min={0}
              max={100}
              step={5}
              aria-label={`${title} volume`}
              value={volumePercent}
              disabled={!config.enabled}
              onChange={e => onVolumeChange(Number(e.target.value) / 100)}
            />
          </div>
        </label>
      </div>
    </div>
  )
}
