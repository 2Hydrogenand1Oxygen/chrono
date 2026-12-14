/**
 * Focus Sessions V2 Preferences & Timestamp-Based Transition Reminder Engine
 *
 * Handles:
 * - Configurable extension visibility threshold
 * - Unused planned focus time allocation policy
 * - Independent Focus & Break ending reminders (offset, sound, volume)
 * - Safe normalization & defaults for legacy/corrupted user data
 * - Pure timestamp-derived reminder firing and re-arming evaluation
 */

import { isValidReminderSoundId, clampVolume, type ReminderSoundId } from './soundEffects.ts'
import type { FocusPhase, FocusSessionState } from './focusSession.ts'
import { getPhaseRemainingTime } from './focusSession.ts'

export type UnusedFocusTimePolicy = 'ask' | 'carry' | 'distribute' | 'discard'

export interface PhaseReminderConfig {
  enabled: boolean
  offsetSeconds: number // e.g. 120 = 2 minutes before end
  sound: ReminderSoundId
  volume: number        // 0.0 .. 1.0
}

export interface FocusPreferences {
  extensionThresholdMinutes: number // Default 10
  unusedFocusPolicy: UnusedFocusTimePolicy
  focusReminder: PhaseReminderConfig
  breakReminder: PhaseReminderConfig
}

export const EXTENSION_THRESHOLD_PRESETS = [5, 10, 15, 20] as const

export const DEFAULT_FOCUS_PREFERENCES: FocusPreferences = {
  extensionThresholdMinutes: 10,
  unusedFocusPolicy: 'ask',
  focusReminder: {
    enabled: true,
    offsetSeconds: 2 * 60,
    sound: 'gentle_chime',
    volume: 0.7,
  },
  breakReminder: {
    enabled: true,
    offsetSeconds: 1 * 60,
    sound: 'soft_bell',
    volume: 0.7,
  },
}

const VALID_POLICIES = new Set<UnusedFocusTimePolicy>(['ask', 'carry', 'distribute', 'discard'])

export function validateExtensionThresholdMinutes(raw: unknown): {
  valid: boolean
  minutes?: number
  error?: string
} {
  if (raw === '' || raw === null || raw === undefined) {
    return { valid: false, error: 'Please enter a threshold in minutes.' }
  }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(n)) {
    return { valid: false, error: 'Threshold must be a valid number.' }
  }
  if (!Number.isInteger(n)) {
    return { valid: false, error: 'Threshold must be a whole number of minutes.' }
  }
  if (n < 1 || n > 720) {
    return { valid: false, error: 'Threshold must be between 1 and 720 minutes.' }
  }
  return { valid: true, minutes: n }
}

export function validateReminderMinutes(raw: unknown): {
  valid: boolean
  minutes?: number
  error?: string
} {
  if (raw === '' || raw === null || raw === undefined) {
    return { valid: false, error: 'Enter reminder minutes.' }
  }
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim())
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 120) {
    return { valid: false, error: 'Reminder must be between 1 and 120 minutes.' }
  }
  return { valid: true, minutes: n }
}

function normalizeSingleReminderConfig(
  raw: Partial<PhaseReminderConfig> | null | undefined,
  defaults: PhaseReminderConfig
): PhaseReminderConfig {
  if (!raw || typeof raw !== 'object') {
    return { ...defaults }
  }
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled
  const rawOffset = typeof raw.offsetSeconds === 'number' && Number.isFinite(raw.offsetSeconds)
    ? Math.round(raw.offsetSeconds)
    : defaults.offsetSeconds
  const offsetSeconds = Math.max(5, Math.min(7200, rawOffset))
  const sound = isValidReminderSoundId(raw.sound) ? raw.sound : defaults.sound
  const volume = clampVolume(raw.volume, defaults.volume)

  return {
    enabled,
    offsetSeconds,
    sound,
    volume,
  }
}

export function normalizeFocusPreferences(raw: unknown): FocusPreferences {
  if (!raw || typeof raw !== 'object') {
    return {
      extensionThresholdMinutes: DEFAULT_FOCUS_PREFERENCES.extensionThresholdMinutes,
      unusedFocusPolicy: DEFAULT_FOCUS_PREFERENCES.unusedFocusPolicy,
      focusReminder: { ...DEFAULT_FOCUS_PREFERENCES.focusReminder },
      breakReminder: { ...DEFAULT_FOCUS_PREFERENCES.breakReminder },
    }
  }
  const obj = raw as Partial<FocusPreferences>
  const thresholdCheck = validateExtensionThresholdMinutes(obj.extensionThresholdMinutes)
  const extensionThresholdMinutes = thresholdCheck.valid && thresholdCheck.minutes !== undefined
    ? thresholdCheck.minutes
    : DEFAULT_FOCUS_PREFERENCES.extensionThresholdMinutes

  const unusedFocusPolicy = VALID_POLICIES.has(obj.unusedFocusPolicy as UnusedFocusTimePolicy)
    ? (obj.unusedFocusPolicy as UnusedFocusTimePolicy)
    : DEFAULT_FOCUS_PREFERENCES.unusedFocusPolicy

  return {
    extensionThresholdMinutes,
    unusedFocusPolicy,
    focusReminder: normalizeSingleReminderConfig(obj.focusReminder, DEFAULT_FOCUS_PREFERENCES.focusReminder),
    breakReminder: normalizeSingleReminderConfig(obj.breakReminder, DEFAULT_FOCUS_PREFERENCES.breakReminder),
  }
}

export function areFocusPreferencesEqual(a?: FocusPreferences | null, b?: FocusPreferences | null): boolean {
  const na = normalizeFocusPreferences(a)
  const nb = normalizeFocusPreferences(b)
  return (
    na.extensionThresholdMinutes === nb.extensionThresholdMinutes &&
    na.unusedFocusPolicy === nb.unusedFocusPolicy &&
    na.focusReminder.enabled === nb.focusReminder.enabled &&
    na.focusReminder.offsetSeconds === nb.focusReminder.offsetSeconds &&
    na.focusReminder.sound === nb.focusReminder.sound &&
    Math.abs(na.focusReminder.volume - nb.focusReminder.volume) < 0.001 &&
    na.breakReminder.enabled === nb.breakReminder.enabled &&
    na.breakReminder.offsetSeconds === nb.breakReminder.offsetSeconds &&
    na.breakReminder.sound === nb.breakReminder.sound &&
    Math.abs(na.breakReminder.volume - nb.breakReminder.volume) < 0.001
  )
}

export function getReminderConfigForPhase(
  phase: FocusPhase,
  prefs: FocusPreferences
): PhaseReminderConfig {
  return phase === 'focus' ? prefs.focusReminder : prefs.breakReminder
}

export interface PhaseReminderEvaluation {
  shouldFire: boolean
  reason:
    | 'fire'
    | 'inactive'
    | 'disabled'
    | 'too_short'
    | 'already_fired'
    | 'not_yet'
    | 'completed'
  phaseId?: string
  phase?: FocusPhase
  remainingSeconds?: number
  msUntilTrigger?: number
  message?: string
  title?: string
  sound?: ReminderSoundId
  volume?: number
}

function formatReminderLeadText(offsetSeconds: number): string {
  if (offsetSeconds >= 60 && offsetSeconds % 60 === 0) {
    const mins = offsetSeconds / 60
    return `${mins} ${mins === 1 ? 'minute' : 'minutes'} left`
  }
  if (offsetSeconds >= 60) {
    const mins = Math.floor(offsetSeconds / 60)
    const secs = offsetSeconds % 60
    return `${mins}m ${secs}s left`
  }
  return `${offsetSeconds} seconds left`
}

export function buildReminderCopy(
  phase: FocusPhase,
  offsetSeconds: number
): { title: string; message: string } {
  const lead = formatReminderLeadText(offsetSeconds)
  if (phase === 'focus') {
    return {
      title: 'Focus ending soon',
      message: `${lead}. Save your work and prepare for a break.`,
    }
  }
  return {
    title: phase === 'long_break' ? 'Long break ending soon' : 'Break ending soon',
    message: `${lead}. Get your study material ready.`,
  }
}

/**
 * Pure, timestamp-based evaluation of whether a transition reminder should fire
 * now or how many milliseconds remain until it should fire.
 *
 * Must be called ONLY after `advanceFocusSession` has processed any elapsed completions,
 * ensuring completed/expired phases never emit stale reminders.
 */
export function evaluatePhaseReminder(
  session: FocusSessionState | null,
  prefs: FocusPreferences,
  now: number = Date.now()
): PhaseReminderEvaluation {
  if (!session || session.status !== 'running' || session.phaseStartedAt === null) {
    return { shouldFire: false, reason: 'inactive' }
  }

  const remaining = getPhaseRemainingTime(session, now)
  if (remaining <= 0) {
    return { shouldFire: false, reason: 'completed', remainingSeconds: 0 }
  }

  const reminderCfg = getReminderConfigForPhase(session.currentPhase, prefs)
  if (!reminderCfg.enabled || reminderCfg.offsetSeconds <= 0) {
    return { shouldFire: false, reason: 'disabled', remainingSeconds: remaining }
  }

  const phaseId = session.currentPhaseId || `${session.id}:${session.currentCycle}:${session.currentPhase}`

  // Suppress if phase total planned duration is equal to or shorter than reminder offset
  // (prevents immediate stale reminder on phase start)
  if (session.phaseDuration <= reminderCfg.offsetSeconds) {
    return {
      shouldFire: false,
      reason: 'too_short',
      phaseId,
      phase: session.currentPhase,
      remainingSeconds: remaining,
    }
  }

  const state = session.reminderState
  if (state && state.phaseId === phaseId) {
    if (state.suppressed) {
      return {
        shouldFire: false,
        reason: 'too_short',
        phaseId,
        phase: session.currentPhase,
        remainingSeconds: remaining,
      }
    }
    if (state.firedAt !== null && state.firedAt !== undefined) {
      return {
        shouldFire: false,
        reason: 'already_fired',
        phaseId,
        phase: session.currentPhase,
        remainingSeconds: remaining,
      }
    }
  }

  if (remaining <= reminderCfg.offsetSeconds) {
    const copy = buildReminderCopy(session.currentPhase, reminderCfg.offsetSeconds)
    return {
      shouldFire: true,
      reason: 'fire',
      phaseId,
      phase: session.currentPhase,
      remainingSeconds: remaining,
      msUntilTrigger: 0,
      title: copy.title,
      message: copy.message,
      sound: reminderCfg.sound,
      volume: reminderCfg.volume,
    }
  }

  const msUntilTrigger = Math.max(0, Math.round((remaining - reminderCfg.offsetSeconds) * 1000))
  return {
    shouldFire: false,
    reason: 'not_yet',
    phaseId,
    phase: session.currentPhase,
    remainingSeconds: remaining,
    msUntilTrigger,
  }
}

/**
 * Determines whether extending a phase after a reminder already fired should re-arm
 * the reminder. Re-arms only when the new remaining duration provides a meaningful
 * lead time above the configured reminder offset (>= offset + 30s).
 */
export function shouldReArmReminderAfterExtension(
  phase: FocusPhase,
  newRemainingSeconds: number,
  prefs?: FocusPreferences | null
): boolean {
  if (!prefs) return false
  const cfg = getReminderConfigForPhase(phase, prefs)
  if (!cfg.enabled || cfg.offsetSeconds <= 0) return false
  const minMargin = Math.max(30, Math.round(cfg.offsetSeconds * 0.25))
  return newRemainingSeconds > cfg.offsetSeconds + minMargin
}
