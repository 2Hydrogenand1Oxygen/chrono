/**
 * Web Audio API sound synthesis & playback manager for Chrono.
 *
 * Features:
 * - Zero external audio dependencies (no asset 404 failures)
 * - Single shared AudioContext respecting browser autoplay restrictions
 * - Non-overlapping playback (stops prior active chime before starting a new one)
 * - Duplicate-playback protection via short cooldown / phase-event dedupe
 * - Volume control (0.0 to 1.0)
 */

export type ReminderSoundId =
  | 'gentle_chime'
  | 'soft_bell'
  | 'warm_pulse'
  | 'crystal_ding'
  | 'minimal_tap'

export interface ReminderSoundOption {
  id: ReminderSoundId
  label: string
  description: string
}

export const REMINDER_SOUND_OPTIONS: ReminderSoundOption[] = [
  { id: 'gentle_chime', label: 'Gentle Chime', description: 'Warm rising three-note harmonic chime' },
  { id: 'soft_bell', label: 'Soft Bell', description: 'Calm resonant single meditation bell' },
  { id: 'warm_pulse', label: 'Warm Pulse', description: 'Soft mellow two-note marimba pulse' },
  { id: 'crystal_ding', label: 'Crystal Ding', description: 'Light airy two-tone upper chime' },
  { id: 'minimal_tap', label: 'Minimal Tap', description: 'Subtle brief double wooden tap' },
]

export function isValidReminderSoundId(value: unknown): value is ReminderSoundId {
  return REMINDER_SOUND_OPTIONS.some(opt => opt.id === value)
}

interface ActiveAudioHandle {
  stop: () => void
}

let sharedCtx: AudioContext | null = null
let activePlayback: ActiveAudioHandle | null = null
let hasUserInteraction = false
let lastPlaybackKey = ''
let lastPlaybackAt = 0

function getAudioContextConstructor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  )
}

function getOrCreateAudioContext(): AudioContext | null {
  const Ctx = getAudioContextConstructor()
  if (!Ctx) return null
  if (!sharedCtx || sharedCtx.state === 'closed') {
    sharedCtx = new Ctx()
  }
  return sharedCtx
}

/**
 * Registers a user gesture so reminder audio can play safely without violating
 * browser autoplay policies. Safe to call multiple times.
 */
export function markAudioUserInteraction(): void {
  hasUserInteraction = true
  try {
    if (sharedCtx && sharedCtx.state === 'suspended') {
      void sharedCtx.resume().catch(() => {})
    }
  } catch {
    // Ignore audio context errors
  }
}

/**
 * Installs passive global listeners to record the user's first interaction.
 * Returns a cleanup function.
 */
export function installAudioGestureListeners(): () => void {
  if (typeof window === 'undefined') return () => {}
  const onInteract = () => {
    markAudioUserInteraction()
  }
  window.addEventListener('pointerdown', onInteract, { passive: true })
  window.addEventListener('keydown', onInteract, { passive: true })
  return () => {
    window.removeEventListener('pointerdown', onInteract)
    window.removeEventListener('keydown', onInteract)
  }
}

export function stopActiveAudio(): void {
  if (activePlayback) {
    try {
      activePlayback.stop()
    } catch {
      // Ignore cleanup errors
    }
    activePlayback = null
  }
}

export function clampVolume(volume: unknown, fallback = 0.7): number {
  if (typeof volume !== 'number' || !Number.isFinite(volume)) return fallback
  return Math.max(0, Math.min(1, volume))
}

interface ToneSpec {
  freq: number
  offsetSec: number
  durSec: number
  type: OscillatorType
  gainScale: number
}

function getSoundPattern(soundId: ReminderSoundId | 'phase_complete'): ToneSpec[] {
  switch (soundId) {
    case 'gentle_chime':
      return [
        { freq: 523.25, offsetSec: 0, durSec: 0.34, type: 'sine', gainScale: 0.75 },
        { freq: 659.25, offsetSec: 0.14, durSec: 0.38, type: 'sine', gainScale: 0.75 },
        { freq: 783.99, offsetSec: 0.28, durSec: 0.55, type: 'sine', gainScale: 0.8 },
      ]
    case 'soft_bell':
      return [
        { freq: 440, offsetSec: 0, durSec: 0.85, type: 'sine', gainScale: 0.9 },
        { freq: 880, offsetSec: 0, durSec: 0.45, type: 'sine', gainScale: 0.22 },
      ]
    case 'warm_pulse':
      return [
        { freq: 329.63, offsetSec: 0, durSec: 0.26, type: 'triangle', gainScale: 0.75 },
        { freq: 440, offsetSec: 0.18, durSec: 0.4, type: 'triangle', gainScale: 0.75 },
      ]
    case 'crystal_ding':
      return [
        { freq: 880, offsetSec: 0, durSec: 0.32, type: 'sine', gainScale: 0.65 },
        { freq: 1174.66, offsetSec: 0.12, durSec: 0.48, type: 'sine', gainScale: 0.65 },
      ]
    case 'minimal_tap':
      return [
        { freq: 620, offsetSec: 0, durSec: 0.09, type: 'sine', gainScale: 0.7 },
        { freq: 740, offsetSec: 0.11, durSec: 0.11, type: 'sine', gainScale: 0.65 },
      ]
    case 'phase_complete':
      return [
        { freq: 523.25, offsetSec: 0, durSec: 0.3, type: 'sine', gainScale: 0.85 },
        { freq: 659.25, offsetSec: 0.15, durSec: 0.3, type: 'sine', gainScale: 0.85 },
        { freq: 783.99, offsetSec: 0.3, durSec: 0.5, type: 'sine', gainScale: 0.9 },
      ]
  }
}

export interface PlaySoundOptions {
  volume?: number
  userInitiated?: boolean
  dedupeKey?: string
  dedupeWindowMs?: number
}

/**
 * Plays a reminder or completion sound cleanly without overlapping or violating autoplay policies.
 * Returns true if audio playback was scheduled, false if skipped or blocked.
 */
export function playChronoSound(
  soundId: ReminderSoundId | 'phase_complete',
  options: PlaySoundOptions = {}
): boolean {
  const volume = clampVolume(options.volume, 0.7)
  if (volume <= 0.001) return false

  if (options.userInitiated) {
    hasUserInteraction = true
  }

  const nowMs = Date.now()
  const dedupeWindowMs = options.dedupeWindowMs ?? 450
  if (options.dedupeKey && options.dedupeKey === lastPlaybackKey && nowMs - lastPlaybackAt < dedupeWindowMs) {
    return false
  }

  try {
    const ctx = getOrCreateAudioContext()
    if (!ctx) return false

    // Do not attempt unprompted playback before the user interacts when browser suspends audio
    if (ctx.state === 'suspended' && !hasUserInteraction && !options.userInitiated) {
      return false
    }

    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {})
      if (!options.userInitiated && ctx.state === 'suspended') {
        return false
      }
    }

    stopActiveAudio()

    const specs = getSoundPattern(soundId)
    const startAt = ctx.currentTime + 0.01
    const maxGain = 0.16 * volume
    const createdNodes: AudioNode[] = []
    const oscs: OscillatorNode[] = []

    for (const spec of specs) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      const t0 = startAt + spec.offsetSec
      const t1 = t0 + spec.durSec
      const peak = Math.max(0.0005, maxGain * spec.gainScale)

      osc.type = spec.type
      osc.frequency.setValueAtTime(spec.freq, t0)

      gain.gain.setValueAtTime(0.0001, t0)
      gain.gain.linearRampToValueAtTime(peak, t0 + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, t1)

      osc.connect(gain)
      gain.connect(ctx.destination)

      osc.start(t0)
      osc.stop(t1 + 0.02)
      oscs.push(osc)
      createdNodes.push(osc, gain)
    }

    const totalMs = Math.max(...specs.map(s => (s.offsetSec + s.durSec) * 1000)) + 60
    const handle: ActiveAudioHandle = {
      stop: () => {
        for (const osc of oscs) {
          try {
            osc.stop()
          } catch {
            // Oscillator may already have stopped
          }
        }
        for (const node of createdNodes) {
          try {
            node.disconnect()
          } catch {
            // Ignore disconnect failures
          }
        }
      },
    }
    activePlayback = handle

    window.setTimeout(() => {
      if (activePlayback === handle) {
        activePlayback = null
      }
    }, totalMs)

    if (options.dedupeKey) {
      lastPlaybackKey = options.dedupeKey
      lastPlaybackAt = nowMs
    }

    return true
  } catch {
    return false
  }
}
