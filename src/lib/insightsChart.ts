import { getDayBoundaryRange, getTrackingDate, isSessionBreak } from './dateUtils.ts'

export type InsightsRange = 'today' | '7d' | '30d' | 'all'

export const SLOTS_PER_DAY = 96 // 15-minute intervals across 24 hours
export const SLOT_SECONDS = 900
export const SLOT_MS = SLOT_SECONDS * 1000

export interface InsightsSessionInput {
  start: number
  end: number
  duration: number
  source?: string
  category?: string
  subcategory?: string
  notes?: string
}

export interface InsightsCategoryInput {
  id: string
  name: string
}

export interface InsightsSlot {
  index: number
  startMinute: number
  endMinute: number
  hour: number
  minute: number
  seconds: number
  hourSeconds: number
  label: string
  shortLabel: string
}

export interface Insights24hSeries {
  range: InsightsRange
  dayStartHour: number
  slots: InsightsSlot[]
  hourTotals: number[]
  totalSeconds: number
  maxSlotSeconds: number
  maxHourSeconds: number
  peakHour: number | null
  peakHourSeconds: number
  peakSlotIndex: number | null
  activeHoursCount: number
  dayStartSlotFraction: number
  dayStartHourTotal: number
  hasData: boolean
}

export interface ChartPoint {
  x: number
  y: number
}

export function formatHour12(hour24: number, compact: boolean = false): string {
  const h = ((hour24 % 24) + 24) % 24
  const h12 = h % 12 || 12
  const ampm = h < 12 ? (compact ? 'a' : 'AM') : (compact ? 'p' : 'PM')
  return compact ? `${h12}${ampm}` : `${h12}:00 ${ampm}`
}

export function formatSlotTime(minuteOfDay: number, compact: boolean = false): string {
  const clamped = ((minuteOfDay % 1440) + 1440) % 1440
  const hour = Math.floor(clamped / 60)
  const minute = clamped % 60
  const h12 = hour % 12 || 12
  const ampm = hour < 12 ? (compact ? 'a' : 'AM') : (compact ? 'p' : 'PM')
  const minStr = String(minute).padStart(2, '0')
  return compact ? `${h12}:${minStr}${ampm}` : `${h12}:${minStr} ${ampm}`
}

export function formatDurationBrief(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  if (s > 0 && s < 60) return `${s}s`
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h > 0) return `${h}h ${m}m`
  return `${m}m`
}

export function getRangeBounds(
  range: InsightsRange,
  now: number,
  dayStartHour: number = 0
): { start: number; end: number } {
  if (range === 'all') {
    return { start: Number.NEGATIVE_INFINITY, end: Number.POSITIVE_INFINITY }
  }

  const tDate = getTrackingDate(now, dayStartHour)
  const todayRange = getDayBoundaryRange(tDate, dayStartHour)

  if (range === 'today') {
    return todayRange
  }

  const daysBack = range === '7d' ? 6 : 29
  const startDate = new Date(tDate.getFullYear(), tDate.getMonth(), tDate.getDate() - daysBack, 0, 0, 0, 0)
  const startRange = getDayBoundaryRange(startDate, dayStartHour)
  return { start: startRange.start, end: todayRange.end }
}

/**
 * Aggregates study/focus session time across all 24 clock hours (00:00–24:00)
 * at 15-minute resolution (96 slots), accurately splitting sessions across
 * midnight and tracking-day boundaries while excluding breaks and paused time.
 */
export function buildInsights24hSeries(params: {
  sessions: InsightsSessionInput[]
  categories?: InsightsCategoryInput[]
  now: number
  dayStartHour?: number
  range?: InsightsRange
}): Insights24hSeries {
  const {
    sessions,
    categories = [],
    now,
    dayStartHour = 0,
    range = 'all',
  } = params

  const slotTotals = new Array<number>(SLOTS_PER_DAY).fill(0)
  const bounds = getRangeBounds(range, now, dayStartHour)

  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i]
    if (!s || s.duration <= 0 || s.end <= s.start) continue
    if (isSessionBreak(s, categories)) continue

    const clipStart = Math.max(s.start, bounds.start)
    const clipEnd = Math.min(s.end, bounds.end)
    if (clipEnd <= clipStart) continue

    const wallSeconds = (s.end - s.start) / 1000
    const activeRatio =
      typeof s.duration === 'number' && s.duration >= 0 && wallSeconds > 0 && s.duration < wallSeconds
        ? s.duration / wallSeconds
        : 1

    const startLocal = new Date(clipStart)
    const endLocal = new Date(Math.max(clipStart, clipEnd - 1))
    const cursor = new Date(startLocal.getFullYear(), startLocal.getMonth(), startLocal.getDate(), 0, 0, 0, 0)
    const endDay = new Date(endLocal.getFullYear(), endLocal.getMonth(), endLocal.getDate(), 0, 0, 0, 0)

    while (cursor.getTime() <= endDay.getTime()) {
      const y = cursor.getFullYear()
      const m = cursor.getMonth()
      const d = cursor.getDate()
      const dayOrigin = cursor.getTime()
      const nextDayOrigin = new Date(y, m, d + 1, 0, 0, 0, 0).getTime()

      const segStart = Math.max(clipStart, dayOrigin)
      const segEnd = Math.min(clipEnd, nextDayOrigin)

      if (segEnd > segStart) {
        const firstSlot = Math.max(0, Math.min(SLOTS_PER_DAY - 1, Math.floor((segStart - dayOrigin) / SLOT_MS)))
        for (let slotIdx = firstSlot; slotIdx < SLOTS_PER_DAY; slotIdx++) {
          const slotStart = dayOrigin + slotIdx * SLOT_MS
          if (slotStart >= segEnd) break
          const slotEnd =
            slotIdx === SLOTS_PER_DAY - 1
              ? Math.max(nextDayOrigin, slotStart + SLOT_MS)
              : slotStart + SLOT_MS
          const overlapMs = Math.min(segEnd, slotEnd) - Math.max(segStart, slotStart)
          if (overlapMs > 0) {
            slotTotals[slotIdx] += (overlapMs / 1000) * activeRatio
          }
        }
      }

      cursor.setDate(cursor.getDate() + 1)
    }
  }

  const hourTotals = new Array<number>(24).fill(0)
  for (let i = 0; i < SLOTS_PER_DAY; i++) {
    hourTotals[Math.floor(i / 4)] += slotTotals[i]
  }

  let totalSeconds = 0
  let maxSlotSeconds = 0
  let peakSlotIndex: number | null = null
  for (let i = 0; i < SLOTS_PER_DAY; i++) {
    const val = slotTotals[i]
    totalSeconds += val
    if (val > maxSlotSeconds) {
      maxSlotSeconds = val
      peakSlotIndex = i
    }
  }

  let maxHourSeconds = 0
  let peakHour: number | null = null
  let activeHoursCount = 0
  for (let h = 0; h < 24; h++) {
    const val = hourTotals[h]
    if (val > 0.5) activeHoursCount += 1
    if (val > maxHourSeconds) {
      maxHourSeconds = val
      peakHour = h
    }
  }

  const slots: InsightsSlot[] = slotTotals.map((seconds, index) => {
    const startMinute = index * 15
    const endMinute = startMinute + 15
    const hour = Math.floor(index / 4)
    const minute = (index % 4) * 15
    const endText = endMinute === 1440 ? '12:00 AM' : formatSlotTime(endMinute)
    return {
      index,
      startMinute,
      endMinute,
      hour,
      minute,
      seconds,
      hourSeconds: hourTotals[hour],
      label: `${formatSlotTime(startMinute)} – ${endText}`,
      shortLabel: formatSlotTime(startMinute, true),
    }
  })

  const normalizedDayStart = ((dayStartHour % 24) + 24) % 24

  return {
    range,
    dayStartHour: normalizedDayStart,
    slots,
    hourTotals,
    totalSeconds,
    maxSlotSeconds,
    maxHourSeconds,
    peakHour,
    peakHourSeconds: maxHourSeconds,
    peakSlotIndex,
    activeHoursCount,
    dayStartSlotFraction: normalizedDayStart / 24,
    dayStartHourTotal: hourTotals[normalizedDayStart] ?? 0,
    hasData: totalSeconds > 0,
  }
}

/**
 * Generates a smooth Monotone Cubic Hermite Spline SVG line path and closed area path.
 * Never overshoots below baselineY or above topY, and handles flat zero spans cleanly.
 */
export function buildMonotoneSplinePaths(
  points: ChartPoint[],
  topY: number,
  baselineY: number
): { linePath: string; areaPath: string } {
  const n = points.length
  if (n === 0) return { linePath: '', areaPath: '' }
  if (n === 1) {
    const p = points[0]
    const linePath = `M ${p.x.toFixed(2)} ${p.y.toFixed(2)}`
    const areaPath = `${linePath} L ${p.x.toFixed(2)} ${baselineY.toFixed(2)} Z`
    return { linePath, areaPath }
  }

  const dx = new Array<number>(n - 1)
  const dy = new Array<number>(n - 1)
  const slopes = new Array<number>(n - 1)

  for (let i = 0; i < n - 1; i++) {
    dx[i] = Math.max(0.0001, points[i + 1].x - points[i].x)
    dy[i] = points[i + 1].y - points[i].y
    slopes[i] = dy[i] / dx[i]
  }

  const tangents = new Array<number>(n)
  tangents[0] = slopes[0]
  tangents[n - 1] = slopes[n - 2]

  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0
    } else {
      tangents[i] = (slopes[i - 1] + slopes[i]) / 2
    }
  }

  // Fritsch-Carlson clamping to prevent oscillation/overshoot
  for (let i = 0; i < n - 1; i++) {
    const s = slopes[i]
    if (s === 0) {
      tangents[i] = 0
      tangents[i + 1] = 0
    } else {
      const alpha = tangents[i] / s
      const beta = tangents[i + 1] / s
      const magSq = alpha * alpha + beta * beta
      if (magSq > 9) {
        const tau = 3 / Math.sqrt(magSq)
        tangents[i] = tau * alpha * s
        tangents[i + 1] = tau * beta * s
      }
    }
  }

  const clampY = (y: number) => Math.max(topY, Math.min(baselineY, y))
  const commands: string[] = [`M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`]

  for (let i = 0; i < n - 1; i++) {
    const thirdDx = dx[i] / 3
    const cx1 = points[i].x + thirdDx
    const cy1 = clampY(points[i].y + tangents[i] * thirdDx)
    const cx2 = points[i + 1].x - thirdDx
    const cy2 = clampY(points[i + 1].y - tangents[i + 1] * thirdDx)
    commands.push(
      `C ${cx1.toFixed(2)} ${cy1.toFixed(2)}, ${cx2.toFixed(2)} ${cy2.toFixed(2)}, ${points[i + 1].x.toFixed(2)} ${points[i + 1].y.toFixed(2)}`
    )
  }

  const linePath = commands.join(' ')
  const first = points[0]
  const last = points[n - 1]
  const areaPath = `${linePath} L ${last.x.toFixed(2)} ${baselineY.toFixed(2)} L ${first.x.toFixed(2)} ${baselineY.toFixed(2)} Z`

  return { linePath, areaPath }
}

/**
 * Applies a circular Gaussian smoothing kernel across a periodic 24-hour series.
 * Eliminates flat-topped step plateaus and sharp single-slot spikes while preserving
 * total area/energy and wrapping smoothly across midnight (23:45 <-> 00:00).
 */
export function smoothCircularSeries(
  values: number[],
  sigma: number = 2.25
): number[] {
  const n = values.length
  if (n === 0) return []
  if (sigma <= 0) return [...values]

  const hasNonZero = values.some(v => v > 0)
  if (!hasNonZero) return new Array<number>(n).fill(0)

  const radius = Math.min(Math.floor(n / 2), Math.max(2, Math.ceil(sigma * 3)))
  const weights: number[] = []
  let weightSum = 0
  for (let k = -radius; k <= radius; k++) {
    const w = Math.exp(-(k * k) / (2 * sigma * sigma))
    weights.push(w)
    weightSum += w
  }

  const normalized = weights.map(w => w / weightSum)
  const out = new Array<number>(n).fill(0)

  for (let i = 0; i < n; i++) {
    let acc = 0
    for (let k = -radius; k <= radius; k++) {
      const idx = (((i + k) % n) + n) % n
      acc += values[idx] * normalized[k + radius]
    }
    out[i] = acc
  }

  return out
}
