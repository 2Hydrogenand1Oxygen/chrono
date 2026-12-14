/**
 * Mini Clock (Document Picture-in-Picture) Snapshot Engine
 *
 * Computes the live mini-window display state directly from timestamps across all
 * Chrono modes (Stopwatch, Timer, Timer Overtime, and multi-cycle Focus Sessions),
 * preventing stale React state freezes and background-tab throttling drift.
 */

import {
  advanceFocusSession,
  getFocusSessionTotals,
  getPhaseRemainingTime,
  type FocusSessionConfig,
  type FocusSessionState,
} from './focusSession.ts'

export type ClockMode = 'stopwatch' | 'timer' | 'focus'

export interface ActiveTimerState {
  mode: 'stopwatch' | 'timer'
  status: 'running' | 'paused'
  startedAt: number | null
  elapsed: number
  duration: number
}

export interface CompletedTimerState {
  duration: number
  finishedAt: number
  sessionId: string
}

export interface MiniClockInput {
  clockMode: ClockMode
  active: ActiveTimerState | null
  completedTimer: CompletedTimerState | null
  activeFocus: FocusSessionState | null
  focusConfig: FocusSessionConfig
  timerInput: string
}

export type MiniClockTone = 'accent' | 'break' | 'paused' | 'overdue' | 'muted'

export type MiniClockActionKind =
  | 'pause'
  | 'resume'
  | 'pause_focus'
  | 'resume_focus'
  | 'skip_break'
  | 'reset_focus'
  | 'dismiss_overtime'
  | 'start_focus'
  | 'start_timer'
  | 'start_stopwatch'

export interface MiniClockAction {
  kind: MiniClockActionKind
  label: string
}

export interface MiniClockSnapshot {
  label: string
  sublabel: string
  timeText: string
  tone: MiniClockTone
  documentTitle: string
  needsStateSync: boolean
  isRunning: boolean
  primaryAction: MiniClockAction | null
  secondaryAction: MiniClockAction | null
}

/**
 * Formats seconds as MM:SS when under 1 hour, or HH:MM:SS when >= 1 hour.
 * Matches Chrono's main countdown & focus session clock formatting.
 */
export function formatCompactDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0
    ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

/**
 * Formats seconds strictly as HH:MM:SS.
 * Matches Chrono's main stopwatch display formatting.
 */
export function formatHmsDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`
}

function getActiveTimerSnapshot(active: ActiveTimerState, now: number): MiniClockSnapshot {
  const delta = active.status === 'running' && active.startedAt !== null
    ? Math.max(0, (now - active.startedAt) / 1000)
    : 0
  const isPaused = active.status === 'paused'

  if (active.mode === 'stopwatch') {
    const liveElapsed = active.elapsed + delta
    const timeText = formatHmsDuration(liveElapsed)
    return {
      label: 'STOPWATCH',
      sublabel: isPaused ? 'PAUSED' : 'IN PROGRESS',
      timeText,
      tone: isPaused ? 'paused' : 'accent',
      documentTitle: `${timeText} · Stopwatch`,
      needsStateSync: false,
      isRunning: !isPaused,
      primaryAction: isPaused
        ? { kind: 'resume', label: 'Resume' }
        : { kind: 'pause', label: 'Pause' },
      secondaryAction: null,
    }
  }

  const rawRemaining = active.duration - active.elapsed - delta
  const needsStateSync = active.status === 'running' && rawRemaining <= 0
  const timeText = formatCompactDuration(Math.max(0, rawRemaining))

  return {
    label: 'TIME REMAINING',
    sublabel: isPaused ? 'PAUSED' : 'IN PROGRESS',
    timeText,
    tone: isPaused ? 'paused' : 'accent',
    documentTitle: `${timeText} · Timer`,
    needsStateSync,
    isRunning: !isPaused,
    primaryAction: isPaused
      ? { kind: 'resume', label: 'Resume' }
      : { kind: 'pause', label: 'Pause' },
    secondaryAction: null,
  }
}

function getFocusSnapshot(
  activeFocus: FocusSessionState,
  now: number
): MiniClockSnapshot {
  let effectiveFocus = activeFocus
  let needsStateSync = false

  if (activeFocus.status === 'running') {
    const advanceRes = advanceFocusSession(activeFocus, now)
    effectiveFocus = advanceRes.session
    needsStateSync = advanceRes.completedIntervals.length > 0 || effectiveFocus !== activeFocus
  }

  if (effectiveFocus.status === 'completed') {
    const totals = getFocusSessionTotals(effectiveFocus)
    return {
      label: 'FOCUS COMPLETED',
      sublabel: `${totals.completedCycles} OF ${effectiveFocus.config.totalCycles} CYCLES`,
      timeText: '00:00',
      tone: 'break',
      documentTitle: 'Focus Completed',
      needsStateSync,
      isRunning: false,
      primaryAction: { kind: 'reset_focus', label: 'New session' },
      secondaryAction: null,
    }
  }

  const remaining = getPhaseRemainingTime(effectiveFocus, now)
  const timeText = formatCompactDuration(remaining)
  const isBreak = effectiveFocus.currentPhase !== 'focus'
  const isPaused = effectiveFocus.status === 'paused'

  const phaseLabel = effectiveFocus.currentPhase === 'focus'
    ? 'FOCUS'
    : effectiveFocus.currentPhase === 'long_break'
      ? 'LONG BREAK'
      : 'SHORT BREAK'

  const titlePhase = isBreak ? 'Break' : 'Focus'
  const resumeLabel = effectiveFocus.phaseElapsed === 0
    ? (isBreak ? 'Start break' : 'Start focus')
    : 'Resume'

  return {
    label: `${phaseLabel} · CYCLE ${effectiveFocus.currentCycle}/${effectiveFocus.config.totalCycles}`,
    sublabel: isPaused ? 'PAUSED' : (isBreak ? 'BREAK TIME' : 'FOCUS IN PROGRESS'),
    timeText,
    tone: isPaused ? 'paused' : (isBreak ? 'break' : 'accent'),
    documentTitle: `${timeText} · ${titlePhase} (${effectiveFocus.currentCycle}/${effectiveFocus.config.totalCycles})`,
    needsStateSync,
    isRunning: effectiveFocus.status === 'running',
    primaryAction: isPaused
      ? { kind: 'resume_focus', label: resumeLabel }
      : { kind: 'pause_focus', label: 'Pause' },
    secondaryAction: isBreak ? { kind: 'skip_break', label: 'End Break Now' } : null,
  }
}

function getOvertimeSnapshot(completedTimer: CompletedTimerState, now: number): MiniClockSnapshot {
  const overtimeSeconds = Math.max(0, Math.floor((now - completedTimer.finishedAt) / 1000))
  const mins = Math.max(1, Math.round(completedTimer.duration / 60))
  const timeText = `-${formatCompactDuration(overtimeSeconds)}`

  return {
    label: `${mins}M TIMER OVER`,
    sublabel: 'OVERTIME',
    timeText,
    tone: 'overdue',
    documentTitle: `${timeText} · ${mins}m over`,
    needsStateSync: false,
    isRunning: true,
    primaryAction: { kind: 'dismiss_overtime', label: 'Dismiss' },
    secondaryAction: null,
  }
}

function getIdleSnapshot(input: MiniClockInput): MiniClockSnapshot {
  if (input.clockMode === 'focus') {
    const timeText = formatCompactDuration(input.focusConfig.focusDuration)
    const cycles = input.focusConfig.totalCycles
    return {
      label: `FOCUS · ${cycles} ${cycles === 1 ? 'CYCLE' : 'CYCLES'}`,
      sublabel: 'READY TO FOCUS',
      timeText,
      tone: 'muted',
      documentTitle: `${timeText} · Focus Ready`,
      needsStateSync: false,
      isRunning: false,
      primaryAction: { kind: 'start_focus', label: 'Start focus' },
      secondaryAction: null,
    }
  }

  if (input.clockMode === 'timer') {
    const seconds = Math.max(0, Math.round(Number(input.timerInput || 0) * 60))
    const timeText = formatCompactDuration(seconds)
    return {
      label: 'TIMER',
      sublabel: 'SET A DURATION',
      timeText,
      tone: 'muted',
      documentTitle: 'Timer',
      needsStateSync: false,
      isRunning: false,
      primaryAction: seconds > 0 ? { kind: 'start_timer', label: 'Start timer' } : null,
      secondaryAction: null,
    }
  }

  return {
    label: 'STOPWATCH',
    sublabel: 'READY WHEN YOU ARE',
    timeText: '00:00:00',
    tone: 'muted',
    documentTitle: 'Chrono',
    needsStateSync: false,
    isRunning: false,
    primaryAction: { kind: 'start_stopwatch', label: 'Start' },
    secondaryAction: null,
  }
}

/**
 * Derives the complete mini-window state snapshot for a given timestamp.
 */
export function getMiniClockSnapshot(
  input: MiniClockInput,
  now: number = Date.now()
): MiniClockSnapshot {
  if (input.active) {
    return getActiveTimerSnapshot(input.active, now)
  }

  if (input.activeFocus) {
    if (input.activeFocus.status === 'running') {
      return getFocusSnapshot(input.activeFocus, now)
    }
    if (
      (input.activeFocus.status === 'paused' || input.activeFocus.status === 'completed') &&
      input.clockMode === 'focus'
    ) {
      return getFocusSnapshot(input.activeFocus, now)
    }
  }

  if (input.completedTimer && input.clockMode !== 'focus') {
    return getOvertimeSnapshot(input.completedTimer, now)
  }

  return getIdleSnapshot(input)
}
