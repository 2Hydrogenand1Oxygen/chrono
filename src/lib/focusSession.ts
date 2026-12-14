/**
 * Focus Session State Machine & Calculation Engine
 *
 * Implements:
 * 1. Dedicated, deterministic focus session state machine
 * 2. Multi-cycle focus and break tracking (Focus -> Short Break -> ... -> Long Break)
 * 3. Exact timestamp-based phase transitions (resilient to background tab throttling and device sleep)
 * 4. Separate accounting for actual vs planned, extended, unused, reallocated, and discarded time
 * 5. Flexible in-phase time extensions with validation, idempotency, and extension history
 * 6. Early phase transitions ("Take Break Now", "End Break Now") and unused focus time allocation
 * 7. Preset configurations (Pomodoro, Deep Work, Extended Focus, Custom) & session recovery
 */

import {
  getReminderConfigForPhase,
  shouldReArmReminderAfterExtension,
  type FocusPreferences,
  type UnusedFocusTimePolicy,
} from './focusReminders.ts'

export type FocusPreset = 'pomodoro' | 'deep_work' | 'extended_focus' | 'custom'

export type FocusPhase = 'focus' | 'short_break' | 'long_break'

export type FocusSessionStatus = 'idle' | 'running' | 'paused' | 'completed' | 'cancelled'

export type UnusedFocusResolutionAction = 'carry' | 'distribute' | 'discard'

export interface FocusSessionConfig {
  preset: FocusPreset
  focusDuration: number       // Seconds (e.g. 50 * 60 = 3000)
  shortBreakDuration: number  // Seconds (e.g. 10 * 60 = 600)
  longBreakDuration: number   // Seconds (e.g. 20 * 60 = 1200)
  totalCycles: number         // Positive integer >= 1
  longBreakEvery: number      // Positive integer >= 1
  autoStartNextPhase: boolean // Default false
  soundEnabled: boolean       // Default true
}

export interface FocusExtensionEvent {
  id: string
  eventType: 'phase_extended' | 'timer_extended'
  phase: FocusPhase | 'timer'
  cycle: number
  addedSeconds: number
  timestamp: number              // Unix ms
  previousPhaseDuration: number  // seconds
  updatedPhaseDuration: number   // seconds
  previousPlannedEndAt: number   // Unix ms
  updatedPlannedEndAt: number    // Unix ms
  requestId?: string
}

export interface FocusAllocationTarget {
  cycle: number
  addedSeconds: number
}

export interface FocusAllocationEvent {
  id: string
  sessionId: string
  sourceIntervalId: string
  sourceCycle: number
  unusedSeconds: number
  policy: UnusedFocusTimePolicy
  action: UnusedFocusResolutionAction
  targetCycles: FocusAllocationTarget[]
  reallocatedSeconds: number
  discardedSeconds: number
  reason?: string
  timestamp: number
}

export interface PendingFocusAllocation {
  id: string
  sessionId: string
  sourceIntervalId: string
  sourceCycle: number
  unusedSeconds: number
  createdAt: number
}

export interface PhaseReminderState {
  phaseId: string
  firedAt: number | null
  firedForPhaseDuration: number | null
  suppressed?: boolean
}

export interface FocusIntervalMetadata {
  sessionId: string
  phase: FocusPhase | 'timer'
  cycle: number
  totalCycles: number
  basePlannedDuration: number
  allocatedDuration: number
  extendedDuration: number
  plannedDuration: number
  actualDuration: number
  unusedPlannedDuration: number
  completed: boolean
  endedEarly?: boolean
  allocationAction?: UnusedFocusResolutionAction
  reallocatedDuration?: number
  discardedDuration?: number
  extensions?: FocusExtensionEvent[]
}

export interface FocusIntervalRecord {
  id: string
  phase: FocusPhase
  cycle: number
  startTime: number           // Unix ms
  endTime: number             // Unix ms
  duration: number            // Actual elapsed duration in seconds
  completed: boolean          // Whether the phase completed its full planned time
  endedEarly?: boolean
  basePlannedDuration?: number
  allocatedDuration?: number
  extendedDuration?: number
  plannedDuration?: number
  unusedPlannedDuration?: number
  extensions?: FocusExtensionEvent[]
  allocation?: FocusAllocationEvent
}

export interface FocusSessionState {
  id: string                  // Unique session ID
  config: FocusSessionConfig
  status: FocusSessionStatus
  currentPhase: FocusPhase
  currentCycle: number        // 1-based (1, 2, ... totalCycles)
  currentPhaseId?: string     // Stable identifier for the active phase instance
  phaseStartedAt: number | null // Unix ms when current phase started or resumed
  phaseElapsed: number        // Accumulated elapsed seconds in current phase before last pause
  phaseDuration: number       // Total planned duration in seconds for current phase (base + allocated + extended)
  phaseBaseDuration?: number      // Configured duration for current phase before carry/distribution/extensions
  phaseAllocatedDuration?: number // Extra seconds carried/distributed into current phase
  phaseExtendedDuration?: number  // Total seconds extended during current phase
  cycleBonusSeconds?: Record<number, number> // Queued extra seconds allocated to upcoming focus cycles
  extensionHistory?: FocusExtensionEvent[]
  allocationHistory?: FocusAllocationEvent[]
  pendingAllocation?: PendingFocusAllocation | null
  reminderState?: PhaseReminderState | null
  category: string            // Category ID
  subcategory: string         // Subcategory name
  intervals: FocusIntervalRecord[]
  createdAt: number           // Unix ms
  completedAt?: number        // Unix ms
}

// ── Limits & Default Presets ─────────────────────────────────────────────────

export const MAX_EXTENSION_MINUTES = 180
export const MAX_PHASE_MINUTES = 720
export const MAX_TIMER_MINUTES = 1440

export const FOCUS_PRESETS: Record<Exclude<FocusPreset, 'custom'>, Omit<FocusSessionConfig, 'preset' | 'autoStartNextPhase' | 'soundEnabled'>> = {
  pomodoro: {
    focusDuration: 25 * 60,
    shortBreakDuration: 5 * 60,
    longBreakDuration: 15 * 60,
    totalCycles: 4,
    longBreakEvery: 4,
  },
  deep_work: {
    focusDuration: 50 * 60,
    shortBreakDuration: 10 * 60,
    longBreakDuration: 20 * 60,
    totalCycles: 3,
    longBreakEvery: 3,
  },
  extended_focus: {
    focusDuration: 90 * 60,
    shortBreakDuration: 15 * 60,
    longBreakDuration: 25 * 60,
    totalCycles: 2,
    longBreakEvery: 2,
  },
}

export const DEFAULT_FOCUS_CONFIG: FocusSessionConfig = {
  preset: 'deep_work',
  focusDuration: 50 * 60,
  shortBreakDuration: 10 * 60,
  longBreakDuration: 20 * 60,
  totalCycles: 3,
  longBreakEvery: 3,
  autoStartNextPhase: false,
  soundEnabled: true,
}

// ── Validation & Estimation Helpers ──────────────────────────────────────────

export function validateFocusConfig(config: {
  focusMinutes?: number
  shortBreakMinutes?: number
  longBreakMinutes?: number
  totalCycles?: number
  longBreakEvery?: number
}): { valid: boolean; errors: string[] } {
  const errors: string[] = []

  if (typeof config.focusMinutes === 'number') {
    if (config.focusMinutes <= 0 || !Number.isFinite(config.focusMinutes)) {
      errors.push('Focus duration must be greater than 0 minutes.')
    } else if (config.focusMinutes > MAX_PHASE_MINUTES) {
      errors.push('Focus duration cannot exceed 720 minutes (12 hours).')
    }
  }

  if (typeof config.shortBreakMinutes === 'number') {
    if (config.shortBreakMinutes <= 0 || !Number.isFinite(config.shortBreakMinutes)) {
      errors.push('Short break duration must be greater than 0 minutes.')
    } else if (config.shortBreakMinutes > 180) {
      errors.push('Short break cannot exceed 180 minutes.')
    }
  }

  if (typeof config.longBreakMinutes === 'number') {
    if (config.longBreakMinutes <= 0 || !Number.isFinite(config.longBreakMinutes)) {
      errors.push('Long break duration must be greater than 0 minutes.')
    } else if (config.longBreakMinutes > 360) {
      errors.push('Long break cannot exceed 360 minutes.')
    }
  }

  if (typeof config.totalCycles === 'number') {
    if (!Number.isInteger(config.totalCycles) || config.totalCycles < 1) {
      errors.push('Number of focus cycles must be at least 1.')
    } else if (config.totalCycles > 24) {
      errors.push('Number of focus cycles cannot exceed 24.')
    }
  }

  if (typeof config.longBreakEvery === 'number') {
    if (!Number.isInteger(config.longBreakEvery) || config.longBreakEvery < 1) {
      errors.push('Long break frequency must be at least 1.')
    }
  }

  return { valid: errors.length === 0, errors }
}

/**
 * Validates custom/preset extension input in minutes.
 * Rejects empty strings, zero, negative numbers, decimals, extremely large numbers, and non-numeric values.
 */
export function validateExtensionMinutes(raw: unknown): {
  valid: boolean
  minutes?: number
  seconds?: number
  error?: string
} {
  if (raw === null || raw === undefined) {
    return { valid: false, error: 'Please enter a duration in minutes.' }
  }

  let numeric: number
  if (typeof raw === 'number') {
    numeric = raw
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) {
      return { valid: false, error: 'Please enter a duration in minutes.' }
    }
    if (!/^[+-]?\d+(\.\d+)?$/.test(trimmed)) {
      return { valid: false, error: 'Enter a valid whole number of minutes.' }
    }
    numeric = Number(trimmed)
  } else {
    return { valid: false, error: 'Enter a valid whole number of minutes.' }
  }

  if (!Number.isFinite(numeric)) {
    return { valid: false, error: 'Enter a valid whole number of minutes.' }
  }
  if (numeric <= 0) {
    return { valid: false, error: 'Extension must be at least 1 minute.' }
  }
  if (!Number.isInteger(numeric)) {
    return { valid: false, error: 'Please enter a whole number of minutes (decimals are not allowed).' }
  }
  if (numeric > MAX_EXTENSION_MINUTES) {
    return { valid: false, error: `Single extension cannot exceed ${MAX_EXTENSION_MINUTES} minutes.` }
  }

  return {
    valid: true,
    minutes: numeric,
    seconds: numeric * 60,
  }
}

/**
 * Calculates estimated total focus, break, and session duration based on configuration.
 */
export function calculateEstimatedSessionDuration(config: {
  focusDuration: number
  shortBreakDuration: number
  longBreakDuration: number
  totalCycles: number
  longBreakEvery: number
}): {
  totalFocusSeconds: number
  totalBreakSeconds: number
  totalSessionSeconds: number
  shortBreakCount: number
  longBreakCount: number
} {
  const { focusDuration, shortBreakDuration, longBreakDuration, totalCycles, longBreakEvery } = config
  const totalFocusSeconds = Math.max(0, focusDuration * totalCycles)

  let shortBreakCount = 0
  let longBreakCount = 0

  for (let cycle = 1; cycle <= totalCycles; cycle++) {
    const isLastCycle = cycle === totalCycles
    const isLongBreak = (cycle % longBreakEvery === 0)

    if (isLastCycle) {
      if (isLongBreak) {
        longBreakCount++
      }
    } else {
      if (isLongBreak) {
        longBreakCount++
      } else {
        shortBreakCount++
      }
    }
  }

  const totalBreakSeconds = (shortBreakCount * shortBreakDuration) + (longBreakCount * longBreakDuration)
  const totalSessionSeconds = totalFocusSeconds + totalBreakSeconds

  return {
    totalFocusSeconds,
    totalBreakSeconds,
    totalSessionSeconds,
    shortBreakCount,
    longBreakCount,
  }
}

// ── State Machine Helpers ────────────────────────────────────────────────────

function uid(): string {
  return Math.random().toString(36).substring(2, 10)
}

function buildPhaseId(sessionId: string, cycle: number, phase: FocusPhase): string {
  return `${sessionId}_c${cycle}_${phase}_${uid()}`
}

function emptyReminderState(phaseId: string): PhaseReminderState {
  return {
    phaseId,
    firedAt: null,
    firedForPhaseDuration: null,
    suppressed: false,
  }
}

/**
 * Safely normalizes any loaded FocusSessionState (including legacy V1 states).
 */
export function normalizeFocusSessionState(raw: unknown): FocusSessionState | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Partial<FocusSessionState>
  if (!obj.id || !obj.config || !obj.currentPhase || !obj.status) return null

  const validPhases = new Set<FocusPhase>(['focus', 'short_break', 'long_break'])
  const validStatuses = new Set<FocusSessionStatus>(['idle', 'running', 'paused', 'completed', 'cancelled'])
  if (!validPhases.has(obj.currentPhase) || !validStatuses.has(obj.status)) return null

  const phaseDuration = typeof obj.phaseDuration === 'number' && Number.isFinite(obj.phaseDuration)
    ? Math.max(1, obj.phaseDuration)
    : getPlannedDurationForPhase(obj.currentPhase, obj.config)
  const currentCycle = typeof obj.currentCycle === 'number' && Number.isInteger(obj.currentCycle) && obj.currentCycle >= 1
    ? obj.currentCycle
    : 1
  const currentPhaseId = typeof obj.currentPhaseId === 'string' && obj.currentPhaseId
    ? obj.currentPhaseId
    : `${obj.id}_c${currentCycle}_${obj.currentPhase}`

  return {
    ...obj,
    id: obj.id,
    config: { ...DEFAULT_FOCUS_CONFIG, ...obj.config },
    status: obj.status,
    currentPhase: obj.currentPhase,
    currentCycle,
    currentPhaseId,
    phaseStartedAt: typeof obj.phaseStartedAt === 'number' ? obj.phaseStartedAt : null,
    phaseElapsed: typeof obj.phaseElapsed === 'number' && Number.isFinite(obj.phaseElapsed) ? Math.max(0, obj.phaseElapsed) : 0,
    phaseDuration,
    phaseBaseDuration: typeof obj.phaseBaseDuration === 'number' && Number.isFinite(obj.phaseBaseDuration)
      ? obj.phaseBaseDuration
      : phaseDuration,
    phaseAllocatedDuration: typeof obj.phaseAllocatedDuration === 'number' && Number.isFinite(obj.phaseAllocatedDuration)
      ? Math.max(0, obj.phaseAllocatedDuration)
      : 0,
    phaseExtendedDuration: typeof obj.phaseExtendedDuration === 'number' && Number.isFinite(obj.phaseExtendedDuration)
      ? Math.max(0, obj.phaseExtendedDuration)
      : 0,
    cycleBonusSeconds: obj.cycleBonusSeconds && typeof obj.cycleBonusSeconds === 'object'
      ? { ...obj.cycleBonusSeconds }
      : {},
    extensionHistory: Array.isArray(obj.extensionHistory) ? obj.extensionHistory : [],
    allocationHistory: Array.isArray(obj.allocationHistory) ? obj.allocationHistory : [],
    pendingAllocation: obj.pendingAllocation && obj.pendingAllocation.sessionId === obj.id
      ? obj.pendingAllocation
      : null,
    reminderState: obj.reminderState && obj.reminderState.phaseId === currentPhaseId
      ? obj.reminderState
      : emptyReminderState(currentPhaseId),
    category: typeof obj.category === 'string' ? obj.category : '',
    subcategory: typeof obj.subcategory === 'string' ? obj.subcategory : '',
    intervals: Array.isArray(obj.intervals) ? obj.intervals : [],
    createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : Date.now(),
  }
}

/**
 * Creates a brand new focus session in the IDLE state.
 */
export function createFocusSession(
  config: FocusSessionConfig,
  category: string = '',
  subcategory: string = ''
): FocusSessionState {
  const id = `fs_${Date.now()}_${uid()}`
  const phaseId = buildPhaseId(id, 1, 'focus')
  return {
    id,
    config: { ...config },
    status: 'idle',
    currentPhase: 'focus',
    currentCycle: 1,
    currentPhaseId: phaseId,
    phaseStartedAt: null,
    phaseElapsed: 0,
    phaseDuration: config.focusDuration,
    phaseBaseDuration: config.focusDuration,
    phaseAllocatedDuration: 0,
    phaseExtendedDuration: 0,
    cycleBonusSeconds: {},
    extensionHistory: [],
    allocationHistory: [],
    pendingAllocation: null,
    reminderState: emptyReminderState(phaseId),
    category,
    subcategory,
    intervals: [],
    createdAt: Date.now(),
  }
}

/**
 * Starts or transitions an idle session to RUNNING.
 */
export function startFocusSession(session: FocusSessionState, now: number = Date.now()): FocusSessionState {
  const phaseId = session.currentPhaseId || buildPhaseId(session.id, session.currentCycle, session.currentPhase)
  return {
    ...session,
    status: 'running',
    currentPhaseId: phaseId,
    phaseStartedAt: now,
    reminderState: session.reminderState ?? emptyReminderState(phaseId),
  }
}

/**
 * Pauses a currently running focus session, recording accumulated phase time without counting paused time.
 */
export function pauseFocusSession(session: FocusSessionState, now: number = Date.now()): FocusSessionState {
  if (session.status !== 'running' || session.phaseStartedAt === null) {
    return session
  }
  const delta = Math.max(0, (now - session.phaseStartedAt) / 1000)
  return {
    ...session,
    status: 'paused',
    phaseStartedAt: null,
    phaseElapsed: session.phaseElapsed + delta,
  }
}

/**
 * Resumes a paused focus session with an exact new timestamp.
 */
export function resumeFocusSession(session: FocusSessionState, now: number = Date.now()): FocusSessionState {
  if (session.status !== 'paused') {
    return session
  }
  const phaseId = session.currentPhaseId || buildPhaseId(session.id, session.currentCycle, session.currentPhase)
  return {
    ...session,
    status: 'running',
    currentPhaseId: phaseId,
    phaseStartedAt: now,
  }
}

/**
 * Computes remaining seconds in the current phase from timestamps.
 */
export function getPhaseRemainingTime(session: FocusSessionState, now: number = Date.now()): number {
  if (session.status === 'completed' || session.status === 'cancelled') {
    return 0
  }
  let currentElapsed = session.phaseElapsed
  if (session.status === 'running' && session.phaseStartedAt !== null) {
    currentElapsed += Math.max(0, (now - session.phaseStartedAt) / 1000)
  }
  return Math.max(0, session.phaseDuration - currentElapsed)
}

/**
 * Computes the authoritative Unix ms end timestamp for a running phase, or null if not running.
 */
export function getPhasePlannedEndAt(session: FocusSessionState): number | null {
  if (session.status !== 'running' || session.phaseStartedAt === null) {
    return null
  }
  const phaseOriginMs = session.phaseStartedAt - (session.phaseElapsed * 1000)
  return phaseOriginMs + (session.phaseDuration * 1000)
}

/**
 * Marks the current phase's reminder as fired in session state so browser refreshes
 * or re-renders never replay the same reminder.
 */
export function markPhaseReminderFired(
  session: FocusSessionState,
  phaseId: string,
  now: number = Date.now()
): FocusSessionState {
  const currentPhaseId = session.currentPhaseId || `${session.id}:${session.currentCycle}:${session.currentPhase}`
  if (currentPhaseId !== phaseId && session.currentPhaseId !== phaseId) {
    return session
  }
  if (
    session.reminderState &&
    session.reminderState.phaseId === phaseId &&
    session.reminderState.firedAt !== null
  ) {
    return session
  }
  return {
    ...session,
    reminderState: {
      phaseId,
      firedAt: now,
      firedForPhaseDuration: session.phaseDuration,
      suppressed: false,
    },
  }
}

/**
 * Determines the next phase and cycle following a completed phase.
 */
export function getNextPhaseInfo(
  currentPhase: FocusPhase,
  currentCycle: number,
  config: FocusSessionConfig
): { nextPhase: FocusPhase; nextCycle: number; isCompleted: boolean } {
  if (currentPhase === 'focus') {
    const isLastCycle = currentCycle >= config.totalCycles
    const isLongBreak = (currentCycle % config.longBreakEvery === 0)

    if (isLastCycle) {
      if (isLongBreak) {
        return { nextPhase: 'long_break', nextCycle: currentCycle, isCompleted: false }
      }
      return { nextPhase: 'focus', nextCycle: currentCycle, isCompleted: true }
    }

    if (isLongBreak) {
      return { nextPhase: 'long_break', nextCycle: currentCycle, isCompleted: false }
    }
    return { nextPhase: 'short_break', nextCycle: currentCycle, isCompleted: false }
  }

  // After short_break or long_break: advance to next focus cycle
  const nextCycle = currentCycle + 1
  if (nextCycle > config.totalCycles) {
    return { nextPhase: 'focus', nextCycle: config.totalCycles, isCompleted: true }
  }
  return { nextPhase: 'focus', nextCycle, isCompleted: false }
}

/**
 * Gets the configured base planned duration in seconds for a specific phase.
 */
export function getPlannedDurationForPhase(phase: FocusPhase, config: FocusSessionConfig): number {
  switch (phase) {
    case 'focus':
      return config.focusDuration
    case 'short_break':
      return config.shortBreakDuration
    case 'long_break':
      return config.longBreakDuration
  }
}

/**
 * Returns the remaining focus cycle numbers strictly following `afterCycle`.
 */
export function getRemainingFocusCycles(afterCycle: number, totalCycles: number): number[] {
  const cycles: number[] = []
  for (let c = afterCycle + 1; c <= totalCycles; c++) {
    cycles.push(c)
  }
  return cycles
}

/**
 * Deterministically computes cycle-by-cycle integer-second additions for unused planned focus time.
 */
export function computeUnusedTimeAllocation(
  unusedSeconds: number,
  action: UnusedFocusResolutionAction,
  eligibleCycles: number[]
): {
  available: boolean
  targetCycles: FocusAllocationTarget[]
  reallocatedSeconds: number
  discardedSeconds: number
  reason?: string
} {
  const cleanUnused = Math.max(0, Math.round(unusedSeconds))
  if (cleanUnused === 0) {
    return {
      available: true,
      targetCycles: [],
      reallocatedSeconds: 0,
      discardedSeconds: 0,
    }
  }

  if (action === 'discard') {
    return {
      available: true,
      targetCycles: [],
      reallocatedSeconds: 0,
      discardedSeconds: cleanUnused,
    }
  }

  if (eligibleCycles.length === 0) {
    return {
      available: false,
      targetCycles: [],
      reallocatedSeconds: 0,
      discardedSeconds: cleanUnused,
      reason: 'no_remaining_focus_blocks',
    }
  }

  if (action === 'carry') {
    return {
      available: true,
      targetCycles: [{ cycle: eligibleCycles[0], addedSeconds: cleanUnused }],
      reallocatedSeconds: cleanUnused,
      discardedSeconds: 0,
    }
  }

  // Distribute evenly in integer seconds; deterministic remainder distributed 1s each to earliest blocks
  const count = eligibleCycles.length
  const baseShare = Math.floor(cleanUnused / count)
  const remainder = cleanUnused % count
  const targetCycles: FocusAllocationTarget[] = eligibleCycles.map((cycle, idx) => ({
    cycle,
    addedSeconds: baseShare + (idx < remainder ? 1 : 0),
  })).filter(t => t.addedSeconds > 0)

  return {
    available: true,
    targetCycles,
    reallocatedSeconds: cleanUnused,
    discardedSeconds: 0,
  }
}

export interface ExtendPhaseResult {
  ok: boolean
  duplicate?: boolean
  session: FocusSessionState
  event?: FocusExtensionEvent
  error?: string
}

export interface CountdownTimerState {
  id?: string
  mode: 'stopwatch' | 'timer'
  status: 'running' | 'paused'
  startedAt: number | null
  elapsed: number
  duration: number
  baseDuration?: number
  extendedDuration?: number
  extensionHistory?: FocusExtensionEvent[]
  category: string
  subcategory: string
  notes?: string
}

export interface ExtendTimerResult {
  ok: boolean
  duplicate?: boolean
  timer: CountdownTimerState
  event?: FocusExtensionEvent
  error?: string
}

interface PrepareExtensionResult {
  ok: boolean
  duplicate?: boolean
  error?: string
  addedSeconds?: number
  newRemaining?: number
  event?: FocusExtensionEvent
}

function prepareExtensionEvent(params: {
  rawMinutes: unknown
  now: number
  remaining: number
  startedAt: number
  elapsedBeforeStart: number
  previousDuration: number
  maxDurationMinutes: number
  eventType: FocusExtensionEvent['eventType']
  phase: FocusExtensionEvent['phase']
  cycle: number
  history: FocusExtensionEvent[]
  requestId?: string
  dedupeWindowMs?: number
  maxDurationLabel: string
  finishingError: string
}): PrepareExtensionResult {
  const {
    rawMinutes,
    now,
    remaining,
    startedAt,
    elapsedBeforeStart,
    previousDuration,
    maxDurationMinutes,
    eventType,
    phase,
    cycle,
    history,
    requestId,
    dedupeWindowMs,
    maxDurationLabel,
    finishingError,
  } = params

  if (remaining <= 0) {
    return { ok: false, error: finishingError }
  }

  const validation = validateExtensionMinutes(rawMinutes)
  if (!validation.valid || validation.seconds === undefined) {
    return { ok: false, error: validation.error || 'Invalid extension duration.' }
  }

  const addedSeconds = validation.seconds

  if (requestId && history.some(ev => ev.requestId === requestId)) {
    return { ok: false, duplicate: true, error: 'Duplicate extension request ignored.' }
  }

  if (dedupeWindowMs && dedupeWindowMs > 0 && history.length > 0) {
    const last = history[history.length - 1]
    if (
      last.phase === phase &&
      last.cycle === cycle &&
      last.addedSeconds === addedSeconds &&
      Math.abs(now - last.timestamp) < dedupeWindowMs
    ) {
      return { ok: false, duplicate: true, error: 'Duplicate extension click ignored.' }
    }
  }

  const updatedDuration = previousDuration + addedSeconds
  if (updatedDuration > maxDurationMinutes * 60) {
    return {
      ok: false,
      error: `${maxDurationLabel} cannot exceed ${maxDurationMinutes} minutes.`,
    }
  }

  const originMs = startedAt - (elapsedBeforeStart * 1000)
  const previousPlannedEndAt = originMs + (previousDuration * 1000)
  const updatedPlannedEndAt = originMs + (updatedDuration * 1000)

  const event: FocusExtensionEvent = {
    id: `ext_${now}_${uid()}`,
    eventType,
    phase,
    cycle,
    addedSeconds,
    timestamp: now,
    previousPhaseDuration: previousDuration,
    updatedPhaseDuration: updatedDuration,
    previousPlannedEndAt,
    updatedPlannedEndAt,
    requestId,
  }

  return {
    ok: true,
    addedSeconds,
    newRemaining: remaining + addedSeconds,
    event,
  }
}

/**
 * Returns remaining seconds for an active or paused standalone Countdown Timer.
 */
export function getCountdownTimerRemaining(
  timer: CountdownTimerState | null,
  now: number = Date.now()
): number {
  if (!timer || timer.mode !== 'timer') return 0
  const runningDelta = timer.status === 'running' && timer.startedAt !== null
    ? Math.max(0, (now - timer.startedAt) / 1000)
    : 0
  return Math.max(0, timer.duration - timer.elapsed - runningDelta)
}

/**
 * Returns planned completion timestamp (Unix ms) for a running standalone Countdown Timer.
 */
export function getCountdownTimerPlannedEndAt(timer: CountdownTimerState | null): number | null {
  if (!timer || timer.mode !== 'timer' || timer.status !== 'running' || timer.startedAt === null) {
    return null
  }
  const originMs = timer.startedAt - (timer.elapsed * 1000)
  return originMs + (timer.duration * 1000)
}

/**
 * Extends a running standalone Countdown Timer by a validated whole number of minutes
 * without resetting elapsed time or restarting the timer.
 */
export function extendActiveCountdownTimer(
  timer: CountdownTimerState | null,
  rawMinutes: unknown,
  now: number = Date.now(),
  options?: {
    requestId?: string
    dedupeWindowMs?: number
  }
): ExtendTimerResult {
  if (!timer || timer.mode !== 'timer') {
    return { ok: false, timer: timer as CountdownTimerState, error: 'No active timer to extend.' }
  }

  if (timer.status !== 'running' || timer.startedAt === null) {
    return { ok: false, timer, error: 'Cannot extend while paused. Resume the timer first.' }
  }

  const remaining = getCountdownTimerRemaining(timer, now)
  const history = timer.extensionHistory ?? []
  const prepared = prepareExtensionEvent({
    rawMinutes,
    now,
    remaining,
    startedAt: timer.startedAt,
    elapsedBeforeStart: timer.elapsed,
    previousDuration: timer.duration,
    maxDurationMinutes: MAX_TIMER_MINUTES,
    eventType: 'timer_extended',
    phase: 'timer',
    cycle: 1,
    history,
    requestId: options?.requestId,
    dedupeWindowMs: options?.dedupeWindowMs,
    maxDurationLabel: 'Total timer duration',
    finishingError: 'This timer is already finishing and cannot be extended.',
  })

  if (!prepared.ok || !prepared.event || prepared.addedSeconds === undefined) {
    return {
      ok: false,
      duplicate: prepared.duplicate,
      timer,
      error: prepared.error,
    }
  }

  const updatedTimer: CountdownTimerState = {
    ...timer,
    baseDuration: timer.baseDuration ?? timer.duration,
    extendedDuration: (timer.extendedDuration ?? 0) + prepared.addedSeconds,
    duration: prepared.event.updatedPhaseDuration,
    extensionHistory: [...history, prepared.event],
  }

  return {
    ok: true,
    timer: updatedTimer,
    event: prepared.event,
  }
}

/**
 * Extends the currently active running phase (focus, short_break, or long_break) by a validated
 * integer number of minutes without resetting elapsed time or restarting the phase.
 */
export function extendActiveFocusPhase(
  session: FocusSessionState | null,
  rawMinutes: unknown,
  now: number = Date.now(),
  options?: {
    requestId?: string
    dedupeWindowMs?: number
    reminderPrefs?: FocusPreferences | null
  }
): ExtendPhaseResult {
  if (!session || session.status === 'idle' || session.status === 'completed' || session.status === 'cancelled') {
    return { ok: false, session: session as FocusSessionState, error: 'No active phase to extend.' }
  }

  if (session.status !== 'running' || session.phaseStartedAt === null) {
    return { ok: false, session, error: 'Cannot extend while paused. Resume the phase first.' }
  }

  const remaining = getPhaseRemainingTime(session, now)
  const history = session.extensionHistory ?? []
  const prepared = prepareExtensionEvent({
    rawMinutes,
    now,
    remaining,
    startedAt: session.phaseStartedAt,
    elapsedBeforeStart: session.phaseElapsed,
    previousDuration: session.phaseDuration,
    maxDurationMinutes: MAX_PHASE_MINUTES,
    eventType: 'phase_extended',
    phase: session.currentPhase,
    cycle: session.currentCycle,
    history,
    requestId: options?.requestId,
    dedupeWindowMs: options?.dedupeWindowMs,
    maxDurationLabel: 'Total phase duration',
    finishingError: 'This phase is already finishing and cannot be extended.',
  })

  if (!prepared.ok || !prepared.event || prepared.addedSeconds === undefined || prepared.newRemaining === undefined) {
    return {
      ok: false,
      duplicate: prepared.duplicate,
      session,
      error: prepared.error,
    }
  }

  const phaseId = session.currentPhaseId || `${session.id}_c${session.currentCycle}_${session.currentPhase}`
  const updatedPhaseDuration = prepared.event.updatedPhaseDuration
  const newRemaining = prepared.newRemaining
  let nextReminderState = session.reminderState ?? emptyReminderState(phaseId)

  if (nextReminderState.phaseId !== phaseId) {
    nextReminderState = emptyReminderState(phaseId)
  } else if (nextReminderState.firedAt !== null) {
    if (shouldReArmReminderAfterExtension(session.currentPhase, newRemaining, options?.reminderPrefs)) {
      nextReminderState = emptyReminderState(phaseId)
    }
  } else if (nextReminderState.suppressed && options?.reminderPrefs) {
    const cfg = getReminderConfigForPhase(session.currentPhase, options.reminderPrefs)
    if (updatedPhaseDuration > cfg.offsetSeconds) {
      nextReminderState = { ...nextReminderState, suppressed: false }
    }
  }

  const updatedSession: FocusSessionState = {
    ...session,
    currentPhaseId: phaseId,
    phaseBaseDuration: session.phaseBaseDuration ?? prepared.event.previousPhaseDuration,
    phaseAllocatedDuration: session.phaseAllocatedDuration ?? 0,
    phaseExtendedDuration: (session.phaseExtendedDuration ?? 0) + prepared.addedSeconds,
    phaseDuration: updatedPhaseDuration,
    extensionHistory: [...history, prepared.event],
    reminderState: nextReminderState,
  }

  return {
    ok: true,
    session: updatedSession,
    event: prepared.event,
  }
}

function getExtensionsForPhase(
  session: FocusSessionState,
  phase: FocusPhase,
  cycle: number
): FocusExtensionEvent[] {
  return (session.extensionHistory ?? []).filter(e => e.phase === phase && e.cycle === cycle)
}

export interface AdvanceResult {
  session: FocusSessionState
  phaseTransitioned?: {
    fromPhase: FocusPhase
    toPhase: FocusPhase
    cycle: number
    completedInterval: FocusIntervalRecord
  }
  sessionFinished?: boolean
  completedIntervals: FocusIntervalRecord[]
}

/**
 * Pure, deterministic engine transition.
 * Handles background tab throttling, device sleep, and multiple elapsed intervals without time drift.
 */
export function advanceFocusSession(session: FocusSessionState, now: number = Date.now()): AdvanceResult {
  if (session.status !== 'running' || session.phaseStartedAt === null) {
    return { session, completedIntervals: [] }
  }

  const initialElapsed = session.phaseElapsed + Math.max(0, (now - session.phaseStartedAt) / 1000)
  if (initialElapsed < session.phaseDuration) {
    return { session, completedIntervals: [] }
  }

  let current: FocusSessionState = {
    ...session,
    intervals: [...session.intervals],
    cycleBonusSeconds: { ...(session.cycleBonusSeconds ?? {}) },
    allocationHistory: [...(session.allocationHistory ?? [])],
  }
  const completedIntervals: FocusIntervalRecord[] = []
  let lastTransition: AdvanceResult['phaseTransitioned'] | undefined

  while (current.status === 'running' && current.phaseStartedAt !== null) {
    const elapsedSoFar = current.phaseElapsed + Math.max(0, (now - current.phaseStartedAt) / 1000)

    if (elapsedSoFar < current.phaseDuration) {
      break
    }

    const phaseStartMs = current.phaseStartedAt - (current.phaseElapsed * 1000)
    const phaseEndMs = phaseStartMs + (current.phaseDuration * 1000)

    const completedInterval: FocusIntervalRecord = {
      id: `int_${phaseStartMs}_${current.currentCycle}_${current.currentPhase}_${uid()}`,
      phase: current.currentPhase,
      cycle: current.currentCycle,
      startTime: phaseStartMs,
      endTime: phaseEndMs,
      duration: current.phaseDuration,
      completed: true,
      endedEarly: false,
      basePlannedDuration: current.phaseBaseDuration ?? current.phaseDuration,
      allocatedDuration: current.phaseAllocatedDuration ?? 0,
      extendedDuration: current.phaseExtendedDuration ?? 0,
      plannedDuration: current.phaseDuration,
      unusedPlannedDuration: 0,
      extensions: getExtensionsForPhase(current, current.currentPhase, current.currentCycle),
    }

    current.intervals.push(completedInterval)
    completedIntervals.push(completedInterval)

    const nextInfo = getNextPhaseInfo(current.currentPhase, current.currentCycle, current.config)

    lastTransition = {
      fromPhase: current.currentPhase,
      toPhase: nextInfo.nextPhase,
      cycle: current.currentCycle,
      completedInterval,
    }

    if (nextInfo.isCompleted) {
      if (current.pendingAllocation) {
        const autoDiscard: FocusAllocationEvent = {
          id: `alloc_${phaseEndMs}_${uid()}`,
          sessionId: current.id,
          sourceIntervalId: current.pendingAllocation.sourceIntervalId,
          sourceCycle: current.pendingAllocation.sourceCycle,
          unusedSeconds: current.pendingAllocation.unusedSeconds,
          policy: 'ask',
          action: 'discard',
          targetCycles: [],
          reallocatedSeconds: 0,
          discardedSeconds: current.pendingAllocation.unusedSeconds,
          reason: 'session_completed_before_decision',
          timestamp: phaseEndMs,
        }
        current.allocationHistory = [...(current.allocationHistory ?? []), autoDiscard]
        current.pendingAllocation = null
      }
      current.status = 'completed'
      current.phaseStartedAt = null
      current.phaseElapsed = current.phaseDuration
      current.completedAt = phaseEndMs
      current.reminderState = null
      return {
        session: current,
        phaseTransitioned: lastTransition,
        sessionFinished: true,
        completedIntervals,
      }
    }

    const baseDuration = getPlannedDurationForPhase(nextInfo.nextPhase, current.config)
    const allocatedDuration = nextInfo.nextPhase === 'focus'
      ? (current.cycleBonusSeconds?.[nextInfo.nextCycle] ?? 0)
      : 0

    if (nextInfo.nextPhase === 'focus' && current.cycleBonusSeconds && nextInfo.nextCycle in current.cycleBonusSeconds) {
      delete current.cycleBonusSeconds[nextInfo.nextCycle]
    }

    const nextPhaseDuration = baseDuration + allocatedDuration
    const nextPhaseId = buildPhaseId(current.id, nextInfo.nextCycle, nextInfo.nextPhase)

    current.currentPhase = nextInfo.nextPhase
    current.currentCycle = nextInfo.nextCycle
    current.currentPhaseId = nextPhaseId
    current.phaseBaseDuration = baseDuration
    current.phaseAllocatedDuration = allocatedDuration
    current.phaseExtendedDuration = 0
    current.phaseDuration = nextPhaseDuration
    current.phaseElapsed = 0
    current.reminderState = emptyReminderState(nextPhaseId)

    if (current.config.autoStartNextPhase) {
      current.phaseStartedAt = phaseEndMs
    } else {
      current.status = 'paused'
      current.phaseStartedAt = null
      current.phaseElapsed = 0
      break
    }
  }

  return {
    session: current,
    phaseTransitioned: lastTransition,
    sessionFinished: current.status === 'completed',
    completedIntervals,
  }
}

export interface TakeBreakNowResult {
  ok: boolean
  session: FocusSessionState
  completedFocusInterval?: FocusIntervalRecord
  allocationEvent?: FocusAllocationEvent
  pendingAllocation?: PendingFocusAllocation | null
  startedBreakPhase?: FocusPhase
  error?: string
}

/**
 * Ends the active focus phase early ("Take Break Now"), records actual focus time,
 * computes unused planned focus time, starts the scheduled break immediately, and
 * either applies the saved unused-time allocation policy or creates a persisted pending allocation.
 */
export function takeBreakNow(
  session: FocusSessionState | null,
  policy: UnusedFocusTimePolicy,
  now: number = Date.now()
): TakeBreakNowResult {
  if (!session || session.status === 'completed' || session.status === 'cancelled' || session.status === 'idle') {
    return { ok: false, session: session as FocusSessionState, error: 'No active focus phase.' }
  }
  if (session.currentPhase !== 'focus') {
    return { ok: false, session, error: 'Take Break Now is only available during a focus phase.' }
  }

  const nextInfo = getNextPhaseInfo('focus', session.currentCycle, session.config)
  if (nextInfo.isCompleted) {
    return { ok: false, session, error: 'No break is scheduled after the final focus block.' }
  }

  let actualElapsedRaw = session.phaseElapsed
  if (session.status === 'running' && session.phaseStartedAt !== null) {
    actualElapsedRaw += Math.max(0, (now - session.phaseStartedAt) / 1000)
  }

  const actualSeconds = Math.max(0, Math.min(session.phaseDuration, Math.round(actualElapsedRaw)))
  const unusedSeconds = Math.max(0, session.phaseDuration - actualSeconds)
  const completedNormally = actualElapsedRaw >= session.phaseDuration

  const startTime = session.phaseStartedAt
    ? session.phaseStartedAt - (session.phaseElapsed * 1000)
    : now - (actualElapsedRaw * 1000)

  const focusInterval: FocusIntervalRecord = {
    id: `int_${Math.round(startTime)}_${session.currentCycle}_focus_${uid()}`,
    phase: 'focus',
    cycle: session.currentCycle,
    startTime: Math.round(startTime),
    endTime: now,
    duration: actualSeconds,
    completed: completedNormally,
    endedEarly: !completedNormally,
    basePlannedDuration: session.phaseBaseDuration ?? session.phaseDuration,
    allocatedDuration: session.phaseAllocatedDuration ?? 0,
    extendedDuration: session.phaseExtendedDuration ?? 0,
    plannedDuration: session.phaseDuration,
    unusedPlannedDuration: unusedSeconds,
    extensions: getExtensionsForPhase(session, 'focus', session.currentCycle),
  }

  const nextCycleBonus = { ...(session.cycleBonusSeconds ?? {}) }
  const nextAllocationHistory = [...(session.allocationHistory ?? [])]
  let pendingAllocation: PendingFocusAllocation | null = session.pendingAllocation ?? null
  let allocationEvent: FocusAllocationEvent | undefined

  // Resolve any older unresolved allocation safely as discarded before creating a new one
  if (pendingAllocation) {
    const supersededEvent: FocusAllocationEvent = {
      id: `alloc_${now}_sup_${uid()}`,
      sessionId: session.id,
      sourceIntervalId: pendingAllocation.sourceIntervalId,
      sourceCycle: pendingAllocation.sourceCycle,
      unusedSeconds: pendingAllocation.unusedSeconds,
      policy: 'ask',
      action: 'discard',
      targetCycles: [],
      reallocatedSeconds: 0,
      discardedSeconds: pendingAllocation.unusedSeconds,
      reason: 'superseded_by_next_transition',
      timestamp: now,
    }
    nextAllocationHistory.push(supersededEvent)
    pendingAllocation = null
  }

  const remainingCycles = getRemainingFocusCycles(session.currentCycle, session.config.totalCycles)

  if (unusedSeconds > 0) {
    if (policy === 'ask') {
      pendingAllocation = {
        id: `alloc_${now}_${uid()}`,
        sessionId: session.id,
        sourceIntervalId: focusInterval.id,
        sourceCycle: session.currentCycle,
        unusedSeconds,
        createdAt: now,
      }
    } else {
      const outcome = computeUnusedTimeAllocation(unusedSeconds, policy, remainingCycles)
      const resolvedAction: UnusedFocusResolutionAction = outcome.available ? policy : 'discard'
      for (const target of outcome.targetCycles) {
        nextCycleBonus[target.cycle] = (nextCycleBonus[target.cycle] ?? 0) + target.addedSeconds
      }
      allocationEvent = {
        id: `alloc_${now}_${uid()}`,
        sessionId: session.id,
        sourceIntervalId: focusInterval.id,
        sourceCycle: session.currentCycle,
        unusedSeconds,
        policy,
        action: resolvedAction,
        targetCycles: outcome.targetCycles,
        reallocatedSeconds: outcome.reallocatedSeconds,
        discardedSeconds: outcome.discardedSeconds,
        reason: outcome.reason,
        timestamp: now,
      }
      nextAllocationHistory.push(allocationEvent)
      focusInterval.allocation = allocationEvent
    }
  }

  const breakDuration = getPlannedDurationForPhase(nextInfo.nextPhase, session.config)
  const breakPhaseId = buildPhaseId(session.id, nextInfo.nextCycle, nextInfo.nextPhase)

  const nextSession: FocusSessionState = {
    ...session,
    status: 'running',
    currentPhase: nextInfo.nextPhase,
    currentCycle: nextInfo.nextCycle,
    currentPhaseId: breakPhaseId,
    phaseStartedAt: now,
    phaseElapsed: 0,
    phaseDuration: breakDuration,
    phaseBaseDuration: breakDuration,
    phaseAllocatedDuration: 0,
    phaseExtendedDuration: 0,
    cycleBonusSeconds: nextCycleBonus,
    allocationHistory: nextAllocationHistory,
    pendingAllocation,
    reminderState: emptyReminderState(breakPhaseId),
    intervals: [...session.intervals, focusInterval],
  }

  return {
    ok: true,
    session: nextSession,
    completedFocusInterval: focusInterval,
    allocationEvent,
    pendingAllocation,
    startedBreakPhase: nextInfo.nextPhase,
  }
}

export interface ResolveAllocationResult {
  ok: boolean
  duplicate?: boolean
  session: FocusSessionState
  allocationEvent?: FocusAllocationEvent
  error?: string
}

/**
 * Atomically and idempotently resolves a pending unused-time allocation dialog choice.
 * Guards against stale dialogs from previous sessions and duplicate submissions.
 */
export function resolvePendingAllocation(
  session: FocusSessionState | null,
  allocationId: string,
  action: UnusedFocusResolutionAction,
  now: number = Date.now()
): ResolveAllocationResult {
  if (!session || session.status === 'completed' || session.status === 'cancelled') {
    return { ok: false, session: session as FocusSessionState, error: 'Session is no longer active.' }
  }

  const pending = session.pendingAllocation
  if (!pending || pending.id !== allocationId || pending.sessionId !== session.id) {
    return { ok: false, session, error: 'Allocation prompt does not match the active session.' }
  }

  const history = session.allocationHistory ?? []
  if (history.some(e => e.sourceIntervalId === pending.sourceIntervalId)) {
    return {
      ok: false,
      duplicate: true,
      session: { ...session, pendingAllocation: null },
      error: 'Unused focus time from this interval was already allocated.',
    }
  }

  // Determine remaining eligible focus cycles. If break already transitioned into the next focus cycle,
  // include currentCycle if currentCycle > pending.sourceCycle so unused time is never orphaned.
  const firstEligible = session.currentPhase === 'focus' && session.currentCycle > pending.sourceCycle
    ? session.currentCycle
    : pending.sourceCycle + 1
  const eligibleCycles: number[] = []
  for (let c = firstEligible; c <= session.config.totalCycles; c++) {
    eligibleCycles.push(c)
  }

  const outcome = computeUnusedTimeAllocation(pending.unusedSeconds, action, eligibleCycles)
  if (!outcome.available && action !== 'discard') {
    return {
      ok: false,
      session,
      error: 'No remaining focus cycles are available for carry or distribution.',
    }
  }

  const nextCycleBonus = { ...(session.cycleBonusSeconds ?? {}) }
  let updatedPhaseDuration = session.phaseDuration
  let updatedPhaseAllocated = session.phaseAllocatedDuration ?? 0

  for (const target of outcome.targetCycles) {
    if (session.currentPhase === 'focus' && target.cycle === session.currentCycle) {
      updatedPhaseDuration += target.addedSeconds
      updatedPhaseAllocated += target.addedSeconds
    } else {
      nextCycleBonus[target.cycle] = (nextCycleBonus[target.cycle] ?? 0) + target.addedSeconds
    }
  }

  const event: FocusAllocationEvent = {
    id: pending.id,
    sessionId: session.id,
    sourceIntervalId: pending.sourceIntervalId,
    sourceCycle: pending.sourceCycle,
    unusedSeconds: pending.unusedSeconds,
    policy: 'ask',
    action,
    targetCycles: outcome.targetCycles,
    reallocatedSeconds: outcome.reallocatedSeconds,
    discardedSeconds: outcome.discardedSeconds,
    reason: outcome.reason,
    timestamp: now,
  }

  const updatedIntervals = session.intervals.map(int =>
    int.id === pending.sourceIntervalId ? { ...int, allocation: event } : int
  )

  const updatedSession: FocusSessionState = {
    ...session,
    phaseDuration: updatedPhaseDuration,
    phaseAllocatedDuration: updatedPhaseAllocated,
    cycleBonusSeconds: nextCycleBonus,
    allocationHistory: [...history, event],
    pendingAllocation: null,
    intervals: updatedIntervals,
  }

  return {
    ok: true,
    session: updatedSession,
    allocationEvent: event,
  }
}

/**
 * Ends the active break phase early ("End Break Now") and immediately transitions to the next focus cycle
 * (or completes the session if this was the final scheduled break).
 * Unused break time is never counted as study time and never transferred to focus duration.
 */
export function skipBreak(session: FocusSessionState, now: number = Date.now()): FocusSessionState {
  if (session.currentPhase === 'focus' || session.status === 'completed' || session.status === 'cancelled' || session.status === 'idle') {
    return session
  }

  let actualElapsed = session.phaseElapsed
  if (session.status === 'running' && session.phaseStartedAt !== null) {
    actualElapsed += Math.max(0, (now - session.phaseStartedAt) / 1000)
  }
  const roundedDuration = Math.max(0, Math.min(session.phaseDuration, Math.round(actualElapsed)))
  const unusedBreakSeconds = Math.max(0, session.phaseDuration - roundedDuration)

  const startTime = session.phaseStartedAt
    ? session.phaseStartedAt - (session.phaseElapsed * 1000)
    : now - (actualElapsed * 1000)

  const breakInterval: FocusIntervalRecord = {
    id: `int_${Math.round(startTime)}_${session.currentCycle}_${session.currentPhase}_${uid()}`,
    phase: session.currentPhase,
    cycle: session.currentCycle,
    startTime: Math.round(startTime),
    endTime: now,
    duration: roundedDuration,
    completed: false,
    endedEarly: true,
    basePlannedDuration: session.phaseBaseDuration ?? session.phaseDuration,
    allocatedDuration: 0,
    extendedDuration: session.phaseExtendedDuration ?? 0,
    plannedDuration: session.phaseDuration,
    unusedPlannedDuration: unusedBreakSeconds,
    extensions: getExtensionsForPhase(session, session.currentPhase, session.currentCycle),
  }

  const updatedIntervals = [...session.intervals, breakInterval]
  const nextInfo = getNextPhaseInfo(session.currentPhase, session.currentCycle, session.config)

  if (nextInfo.isCompleted) {
    const nextAllocationHistory = [...(session.allocationHistory ?? [])]
    if (session.pendingAllocation) {
      nextAllocationHistory.push({
        id: `alloc_${now}_${uid()}`,
        sessionId: session.id,
        sourceIntervalId: session.pendingAllocation.sourceIntervalId,
        sourceCycle: session.pendingAllocation.sourceCycle,
        unusedSeconds: session.pendingAllocation.unusedSeconds,
        policy: 'ask',
        action: 'discard',
        targetCycles: [],
        reallocatedSeconds: 0,
        discardedSeconds: session.pendingAllocation.unusedSeconds,
        reason: 'session_completed_before_decision',
        timestamp: now,
      })
    }

    return {
      ...session,
      status: 'completed',
      intervals: updatedIntervals,
      allocationHistory: nextAllocationHistory,
      pendingAllocation: null,
      phaseStartedAt: null,
      phaseElapsed: 0,
      completedAt: now,
      reminderState: null,
    }
  }

  const nextCycleBonus = { ...(session.cycleBonusSeconds ?? {}) }
  const baseDuration = getPlannedDurationForPhase(nextInfo.nextPhase, session.config)
  const allocatedDuration = nextInfo.nextPhase === 'focus'
    ? (nextCycleBonus[nextInfo.nextCycle] ?? 0)
    : 0
  if (nextInfo.nextPhase === 'focus' && nextInfo.nextCycle in nextCycleBonus) {
    delete nextCycleBonus[nextInfo.nextCycle]
  }
  const nextPhaseDuration = baseDuration + allocatedDuration
  const nextPhaseId = buildPhaseId(session.id, nextInfo.nextCycle, nextInfo.nextPhase)

  return {
    ...session,
    status: 'running',
    currentPhase: nextInfo.nextPhase,
    currentCycle: nextInfo.nextCycle,
    currentPhaseId: nextPhaseId,
    phaseStartedAt: now,
    phaseElapsed: 0,
    phaseDuration: nextPhaseDuration,
    phaseBaseDuration: baseDuration,
    phaseAllocatedDuration: allocatedDuration,
    phaseExtendedDuration: 0,
    cycleBonusSeconds: nextCycleBonus,
    reminderState: emptyReminderState(nextPhaseId),
    intervals: updatedIntervals,
  }
}

export const endBreakEarly = skipBreak

/**
 * Ends a focus session immediately (user ends early).
 * Any active interval in progress is recorded with its actual elapsed duration.
 */
export function endFocusSession(
  session: FocusSessionState,
  now: number = Date.now(),
  markCompleted: boolean = true
): { session: FocusSessionState; finalInterval?: FocusIntervalRecord } {
  if (session.status === 'completed' || session.status === 'cancelled') {
    return { session }
  }

  let actualElapsed = session.phaseElapsed
  if (session.status === 'running' && session.phaseStartedAt !== null) {
    actualElapsed += Math.max(0, (now - session.phaseStartedAt) / 1000)
  }

  let finalInterval: FocusIntervalRecord | undefined
  const updatedIntervals = [...session.intervals]

  if (actualElapsed >= 5) {
    const roundedDuration = Math.min(session.phaseDuration, Math.round(actualElapsed))
    const unusedSeconds = Math.max(0, session.phaseDuration - roundedDuration)
    const startTime = session.phaseStartedAt
      ? session.phaseStartedAt - (session.phaseElapsed * 1000)
      : now - (actualElapsed * 1000)

    finalInterval = {
      id: `int_${Math.round(startTime)}_${session.currentCycle}_${session.currentPhase}_${uid()}`,
      phase: session.currentPhase,
      cycle: session.currentCycle,
      startTime: Math.round(startTime),
      endTime: now,
      duration: roundedDuration,
      completed: actualElapsed >= session.phaseDuration,
      endedEarly: actualElapsed < session.phaseDuration,
      basePlannedDuration: session.phaseBaseDuration ?? session.phaseDuration,
      allocatedDuration: session.phaseAllocatedDuration ?? 0,
      extendedDuration: session.phaseExtendedDuration ?? 0,
      plannedDuration: session.phaseDuration,
      unusedPlannedDuration: unusedSeconds,
      extensions: getExtensionsForPhase(session, session.currentPhase, session.currentCycle),
    }
    updatedIntervals.push(finalInterval)
  }

  const nextAllocationHistory = [...(session.allocationHistory ?? [])]
  if (session.pendingAllocation) {
    nextAllocationHistory.push({
      id: `alloc_${now}_${uid()}`,
      sessionId: session.id,
      sourceIntervalId: session.pendingAllocation.sourceIntervalId,
      sourceCycle: session.pendingAllocation.sourceCycle,
      unusedSeconds: session.pendingAllocation.unusedSeconds,
      policy: 'ask',
      action: 'discard',
      targetCycles: [],
      reallocatedSeconds: 0,
      discardedSeconds: session.pendingAllocation.unusedSeconds,
      reason: 'session_ended_before_decision',
      timestamp: now,
    })
  }

  const completedSession: FocusSessionState = {
    ...session,
    status: markCompleted ? 'completed' : 'cancelled',
    phaseStartedAt: null,
    phaseElapsed: actualElapsed,
    intervals: updatedIntervals,
    allocationHistory: nextAllocationHistory,
    pendingAllocation: null,
    reminderState: null,
    completedAt: now,
  }

  return { session: completedSession, finalInterval }
}

/**
 * Returns focus and break totals for a session (actual time only).
 */
export function getFocusSessionTotals(session: FocusSessionState): {
  totalFocusSeconds: number
  totalBreakSeconds: number
  completedCycles: number
} {
  let totalFocusSeconds = 0
  let totalBreakSeconds = 0
  const completedFocusCycles = new Set<number>()

  for (const int of session.intervals) {
    if (int.phase === 'focus') {
      totalFocusSeconds += int.duration
      if (int.completed) {
        completedFocusCycles.add(int.cycle)
      }
    } else {
      totalBreakSeconds += int.duration
    }
  }

  return {
    totalFocusSeconds,
    totalBreakSeconds,
    completedCycles: completedFocusCycles.size,
  }
}

export interface FocusSessionAccounting {
  plannedFocusSeconds: number
  actualFocusSeconds: number
  plannedBreakSeconds: number
  actualBreakSeconds: number
  extendedFocusSeconds: number
  extendedBreakSeconds: number
  unusedFocusSeconds: number
  reallocatedFocusSeconds: number
  discardedFocusSeconds: number
}

/**
 * Computes full planned vs actual, extended, unused, reallocated, and discarded accounting
 * across all recorded intervals and events in a focus session.
 */
export function getFocusSessionAccounting(session: FocusSessionState): FocusSessionAccounting {
  let plannedFocusSeconds = 0
  let actualFocusSeconds = 0
  let plannedBreakSeconds = 0
  let actualBreakSeconds = 0
  let extendedFocusSeconds = 0
  let extendedBreakSeconds = 0
  let unusedFocusSeconds = 0
  let reallocatedFocusSeconds = 0
  let discardedFocusSeconds = 0

  for (const int of session.intervals) {
    const planned = int.plannedDuration ?? int.duration
    if (int.phase === 'focus') {
      plannedFocusSeconds += planned
      actualFocusSeconds += int.duration
      extendedFocusSeconds += int.extendedDuration ?? 0
      unusedFocusSeconds += int.unusedPlannedDuration ?? Math.max(0, planned - int.duration)
    } else {
      plannedBreakSeconds += planned
      actualBreakSeconds += int.duration
      extendedBreakSeconds += int.extendedDuration ?? 0
    }
  }

  for (const alloc of session.allocationHistory ?? []) {
    reallocatedFocusSeconds += alloc.reallocatedSeconds
    discardedFocusSeconds += alloc.discardedSeconds
  }

  return {
    plannedFocusSeconds,
    actualFocusSeconds,
    plannedBreakSeconds,
    actualBreakSeconds,
    extendedFocusSeconds,
    extendedBreakSeconds,
    unusedFocusSeconds,
    reallocatedFocusSeconds,
    discardedFocusSeconds,
  }
}

/**
 * Builds structured focus metadata to attach to a persisted AppSession interval record.
 */
export function buildIntervalMetadata(
  interval: FocusIntervalRecord,
  session: FocusSessionState
): FocusIntervalMetadata {
  const basePlannedDuration = interval.basePlannedDuration ?? getPlannedDurationForPhase(interval.phase, session.config)
  const allocatedDuration = interval.allocatedDuration ?? 0
  const extendedDuration = interval.extendedDuration ?? 0
  const plannedDuration = interval.plannedDuration ?? (basePlannedDuration + allocatedDuration + extendedDuration)

  return {
    sessionId: session.id,
    phase: interval.phase,
    cycle: interval.cycle,
    totalCycles: session.config.totalCycles,
    basePlannedDuration,
    allocatedDuration,
    extendedDuration,
    plannedDuration,
    actualDuration: interval.duration,
    unusedPlannedDuration: interval.unusedPlannedDuration ?? 0,
    completed: interval.completed,
    endedEarly: interval.endedEarly,
    allocationAction: interval.allocation?.action,
    reallocatedDuration: interval.allocation?.reallocatedSeconds,
    discardedDuration: interval.allocation?.discardedSeconds,
    extensions: interval.extensions && interval.extensions.length > 0 ? interval.extensions : undefined,
  }
}

/**
 * Builds structured metadata for an extended standalone Countdown Timer session record.
 */
export function buildTimerExtensionMetadata(
  timer: CountdownTimerState,
  actualDuration: number,
  completed: boolean
): FocusIntervalMetadata {
  const basePlannedDuration = timer.baseDuration ?? Math.max(0, timer.duration - (timer.extendedDuration ?? 0))
  const extendedDuration = timer.extendedDuration ?? 0
  const plannedDuration = timer.duration
  const cleanActual = Math.max(0, Math.round(actualDuration))
  const unusedPlannedDuration = Math.max(0, plannedDuration - cleanActual)

  return {
    sessionId: timer.id || `tmr_${timer.startedAt ?? Date.now()}`,
    phase: 'timer',
    cycle: 1,
    totalCycles: 1,
    basePlannedDuration,
    allocatedDuration: 0,
    extendedDuration,
    plannedDuration,
    actualDuration: cleanActual,
    unusedPlannedDuration,
    completed,
    endedEarly: !completed,
    extensions: timer.extensionHistory && timer.extensionHistory.length > 0 ? timer.extensionHistory : undefined,
  }
}
