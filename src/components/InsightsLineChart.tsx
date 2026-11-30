import { memo, useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  buildInsights24hSeries,
  buildMonotoneSplinePaths,
  formatDurationBrief,
  formatHour12,
  smoothCircularSeries,
  type ChartPoint,
  type InsightsCategoryInput,
  type InsightsRange,
  type InsightsSessionInput,
} from '../lib/insightsChart'

interface InsightsLineChartProps {
  sessions: InsightsSessionInput[]
  categories: InsightsCategoryInput[]
  now: number
  dayStartHour?: number
}

const RANGE_OPTIONS: Array<{ id: InsightsRange; label: string; description: string }> = [
  { id: 'today', label: 'Today', description: 'Current tracking day' },
  { id: '7d', label: '7D', description: 'Last 7 tracking days' },
  { id: '30d', label: '30D', description: 'Last 30 tracking days' },
  { id: 'all', label: 'All', description: 'All recorded focus' },
]

export const InsightsLineChart = memo(function InsightsLineChart({
  sessions,
  categories,
  now,
  dayStartHour = 0,
}: InsightsLineChartProps) {
  const uid = useId().replace(/:/g, '')
  const canvasWrapRef = useRef<HTMLDivElement | null>(null)
  const svgRef = useRef<SVGSVGElement | null>(null)

  const [range, setRange] = useState<InsightsRange>('all')
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null)
  const [dims, setDims] = useState<{ width: number; height: number }>({ width: 760, height: 224 })

  useEffect(() => {
    const el = canvasWrapRef.current
    if (!el) return

    const updateSize = () => {
      const rect = el.getBoundingClientRect()
      const w = Math.max(280, Math.round(rect.width))
      const h = w < 520 ? 186 : 228
      setDims(prev => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
    }

    updateSize()
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateSize)
      ro.observe(el)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', updateSize)
    return () => window.removeEventListener('resize', updateSize)
  }, [])

  const series = useMemo(
    () =>
      buildInsights24hSeries({
        sessions,
        categories,
        now,
        dayStartHour,
        range,
      }),
    [sessions, categories, now, dayStartHour, range]
  )

  const isCompact = dims.width < 520
  const padLeft = 10
  const padRight = 10
  const padTop = 34
  const padBottom = 30
  const plotWidth = Math.max(100, dims.width - padLeft - padRight)
  const plotHeight = Math.max(80, dims.height - padTop - padBottom)
  const baselineY = padTop + plotHeight

  const {
    linePath,
    areaPath,
    slotCoords,
    dayStartX,
    dayStartCurveY,
    nowX,
    nowCurveY,
  } = useMemo(() => {
    const { slots, hasData, dayStartHour: dsh } = series
    const rawValues = slots.map(s => s.seconds)
    const smoothValues = smoothCircularSeries(rawValues, 2.35)
    const maxSmooth = Math.max(0, ...smoothValues)

    const yScale = (val: number) => {
      if (!hasData || maxSmooth <= 0) return baselineY
      return baselineY - (val / maxSmooth) * (plotHeight * 0.88)
    }

    const midnightEdgeVal = (smoothValues[0] + smoothValues[smoothValues.length - 1]) / 2

    const coords: ChartPoint[] = smoothValues.map((val, i) => ({
      x: padLeft + ((i + 0.5) / smoothValues.length) * plotWidth,
      y: yScale(val),
    }))

    const splinePoints: ChartPoint[] = [
      { x: padLeft, y: yScale(midnightEdgeVal) },
      ...coords,
      { x: padLeft + plotWidth, y: yScale(midnightEdgeVal) },
    ]

    const { linePath: lp, areaPath: ap } = buildMonotoneSplinePaths(
      splinePoints,
      padTop,
      baselineY
    )

    const dshX = padLeft + (dsh / 24) * plotWidth
    const dshVal =
      dsh === 0
        ? midnightEdgeVal
        : (smoothValues[dsh * 4 - 1] + smoothValues[dsh * 4]) / 2
    const dshY = yScale(dshVal)

    const nowDate = new Date(now)
    const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes()
    const nX = padLeft + (nowMin / 1440) * plotWidth
    const nSlotIdx = Math.min(95, Math.floor(nowMin / 15))
    const nY = yScale(smoothValues[nSlotIdx])

    return {
      linePath: lp,
      areaPath: ap,
      slotCoords: coords,
      dayStartX: dshX,
      dayStartCurveY: dshY,
      nowX: nX,
      nowCurveY: nY,
    }
  }, [series, dims.width, dims.height, padLeft, padTop, plotWidth, plotHeight, baselineY, now])

  const updateHoveredFromClientX = (clientX: number) => {
    const svg = svgRef.current
    if (!svg) return
    const rect = svg.getBoundingClientRect()
    if (rect.width <= 0) return
    const relX = ((clientX - rect.left) / rect.width) * dims.width
    const norm = Math.max(0, Math.min(0.9999, (relX - padLeft) / plotWidth))
    const idx = Math.min(95, Math.max(0, Math.floor(norm * 96)))
    setHoveredIdx(idx)
  }

  const hoveredSlot = hoveredIdx !== null ? series.slots[hoveredIdx] : null
  const hoveredPoint = hoveredIdx !== null ? slotCoords[hoveredIdx] : null

  const activeRangeMeta = RANGE_OPTIONS.find(o => o.id === range) || RANGE_OPTIONS[3]
  const dayStartLabel = formatHour12(series.dayStartHour, isCompact)
  const dayStartPercent = (dayStartX / dims.width) * 100
  const dayStartAlignClass =
    dayStartPercent < (isCompact ? 22 : 12)
      ? 'align-start'
      : dayStartPercent > (isCompact ? 78 : 88)
        ? 'align-end'
        : 'align-center'

  const xTicks = isCompact ? [0, 6, 12, 18, 24] : [0, 3, 6, 9, 12, 15, 18, 21, 24]

  const lineGradId = `insights-line-${uid}`
  const areaGradId = `insights-area-${uid}`
  const dotPatternId = `insights-dots-${uid}`
  const dotFadeId = `insights-dot-fade-${uid}`
  const dotMaskId = `insights-dot-mask-${uid}`
  const areaClipId = `insights-area-clip-${uid}`

  return (
    <div className="insights-line-chart">
      {/* Hero Summary / Live Scrub Header (matches screenshot hierarchy) */}
      <div className="insights-chart-hero">
        <div className="insights-chart-status-row">
          {hoveredSlot ? (
            <span className="insights-trend-badge scrubbing">
              <i className="insights-scrub-dot" />
              <span>{hoveredSlot.label}</span>
              <span className="insights-trend-sub">
                · {formatDurationBrief(hoveredSlot.seconds)} in 15m slot
              </span>
            </span>
          ) : series.hasData && series.peakHour !== null ? (
            <span className="insights-trend-badge">
              <span className="insights-trend-arrow">▲</span>
              <span>Peak at {formatHour12(series.peakHour, isCompact)}</span>{' '}
              <span className="insights-trend-sub">
                ({formatDurationBrief(series.peakHourSeconds)})
              </span>
            </span>
          ) : (
            <span className="insights-trend-badge empty">
              <span>24-hour distribution · No focus sessions in range</span>
            </span>
          )}
        </div>

        <div className="insights-metrics-row">
          <div className="insights-metric-block">
            <div className="insights-metric-value">
              {hoveredSlot
                ? formatDurationBrief(hoveredSlot.hourSeconds)
                : formatDurationBrief(series.totalSeconds)}
            </div>
            <div className="insights-metric-label">
              {hoveredSlot
                ? `${formatHour12(hoveredSlot.hour, isCompact)} hour total`
                : activeRangeMeta.description}
            </div>
          </div>

          <div className="insights-metric-block">
            <div className="insights-metric-value">
              {hoveredSlot
                ? formatDurationBrief(hoveredSlot.seconds)
                : formatHour12(series.dayStartHour)}
            </div>
            <div className="insights-metric-label">
              {hoveredSlot ? (
                'Selected 15m window'
              ) : (
                <span className="insights-daystart-legend">
                  <i />
                  User day start
                </span>
              )}
            </div>
          </div>

          <div className="insights-metric-block">
            <div className="insights-metric-value">
              {series.activeHoursCount} / 24h
            </div>
            <div className="insights-metric-label">Active hours</div>
          </div>
        </div>
      </div>

      {/* 24-Hour SVG Line Chart with Dotted Matrix Area Fill & Day Start Marker */}
      <div className="insights-chart-canvas" ref={canvasWrapRef}>
        <div
          className={`insights-daystart-pill ${dayStartAlignClass}`}
          style={{ left: `${dayStartPercent}%` }}
          title={`Your tracking day resets at ${formatHour12(series.dayStartHour)}`}
        >
          <span className="insights-daystart-pill-dot" />
          <span>Day starts · {dayStartLabel}</span>
        </div>

        <svg
          ref={svgRef}
          className="insights-chart-svg"
          viewBox={`0 0 ${dims.width} ${dims.height}`}
          role="img"
          aria-label={`24-hour focus activity line chart. Day starts at ${formatHour12(series.dayStartHour)}.`}
          onMouseMove={e => updateHoveredFromClientX(e.clientX)}
          onMouseLeave={() => setHoveredIdx(null)}
          onTouchStart={e => {
            if (e.touches[0]) updateHoveredFromClientX(e.touches[0].clientX)
          }}
          onTouchMove={e => {
            if (e.touches[0]) updateHoveredFromClientX(e.touches[0].clientX)
          }}
          onTouchEnd={() => setHoveredIdx(null)}
        >
          <defs>
            <linearGradient id={lineGradId} x1="0%" y1="0%" x2="100%" y2="0%">
              <stop offset="0%" stopColor="var(--chart-line-start)" />
              <stop offset="55%" stopColor="var(--chart-line-mid)" />
              <stop offset="100%" stopColor="var(--chart-line-end)" />
            </linearGradient>

            <linearGradient id={areaGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent-primary)" stopOpacity="0.22" />
              <stop offset="62%" stopColor="var(--accent-secondary)" stopOpacity="0.06" />
              <stop offset="100%" stopColor="var(--accent-primary)" stopOpacity="0" />
            </linearGradient>

            <pattern id={dotPatternId} width="7" height="7" patternUnits="userSpaceOnUse">
              <circle cx="2" cy="2" r="1.05" fill="var(--chart-dot-color)" />
            </pattern>

            <linearGradient id={dotFadeId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="white" stopOpacity="1" />
              <stop offset="58%" stopColor="white" stopOpacity="0.45" />
              <stop offset="100%" stopColor="white" stopOpacity="0.04" />
            </linearGradient>

            <mask id={dotMaskId}>
              <rect
                x={padLeft}
                y={padTop}
                width={plotWidth}
                height={plotHeight}
                fill={`url(#${dotFadeId})`}
              />
            </mask>

            <clipPath id={areaClipId}>
              <path d={areaPath} />
            </clipPath>
          </defs>

          {/* Subtle baseline */}
          <line
            x1={padLeft}
            y1={baselineY}
            x2={padLeft + plotWidth}
            y2={baselineY}
            stroke="var(--divider-line)"
            strokeWidth="1"
          />

          {/* Area wash + Dotted halftone matrix clipped strictly beneath the line */}
          {series.hasData && (
            <g>
              <path d={areaPath} fill={`url(#${areaGradId})`} />
              <rect
                x={padLeft}
                y={padTop}
                width={plotWidth}
                height={plotHeight}
                fill={`url(#${dotPatternId})`}
                clipPath={`url(#${areaClipId})`}
                mask={`url(#${dotMaskId})`}
              />
            </g>
          )}

          {/* Ambient glow under curve */}
          <path
            d={linePath}
            fill="none"
            stroke={`url(#${lineGradId})`}
            strokeWidth="5"
            strokeOpacity={series.hasData ? 0.22 : 0.08}
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* Main crisp continuous line */}
          <path
            d={linePath}
            fill="none"
            stroke={`url(#${lineGradId})`}
            strokeWidth={series.hasData ? 2.35 : 1.5}
            strokeOpacity={series.hasData ? 1 : 0.35}
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          {/* User's Start-of-Day vertical marker */}
          <g className="insights-daystart-marker">
            <line
              x1={dayStartX}
              y1={padTop - 8}
              x2={dayStartX}
              y2={baselineY}
              stroke="var(--chart-daystart-color)"
              strokeWidth="1.5"
              strokeDasharray="4 4"
              strokeOpacity="0.88"
            />
            <circle
              cx={dayStartX}
              cy={baselineY}
              r="3"
              fill="var(--chart-daystart-color)"
            />
            <circle
              cx={dayStartX}
              cy={dayStartCurveY}
              r="5.5"
              fill="var(--chart-daystart-color)"
              fillOpacity="0.24"
            />
            <circle
              cx={dayStartX}
              cy={dayStartCurveY}
              r="3"
              fill="var(--chart-daystart-color)"
              stroke="var(--bg-main)"
              strokeWidth="1.5"
            />
          </g>

          {/* Subtle current-time marker when viewing Today */}
          {range === 'today' && (
            <g className="insights-now-marker">
              <line
                x1={nowX}
                y1={padTop + 6}
                x2={nowX}
                y2={baselineY}
                stroke="var(--accent-primary)"
                strokeWidth="1"
                strokeDasharray="2 3"
                strokeOpacity="0.45"
              />
              <circle
                cx={nowX}
                cy={nowCurveY}
                r="3.2"
                fill="var(--accent-primary)"
                stroke="var(--bg-main)"
                strokeWidth="1.5"
              />
            </g>
          )}

          {/* Hover / touch scrub crosshair & glowing focal point */}
          {hoveredPoint && (
            <g className="insights-hover-marker">
              <line
                x1={hoveredPoint.x}
                y1={padTop}
                x2={hoveredPoint.x}
                y2={baselineY}
                stroke="var(--text-muted)"
                strokeWidth="1"
                strokeDasharray="3 3"
                strokeOpacity="0.7"
              />
              <circle
                cx={hoveredPoint.x}
                cy={hoveredPoint.y}
                r="7.5"
                fill="var(--accent-primary)"
                fillOpacity="0.22"
              />
              <circle
                cx={hoveredPoint.x}
                cy={hoveredPoint.y}
                r="4"
                fill="var(--chart-line-start)"
                stroke="var(--bg-main)"
                strokeWidth="2"
              />
            </g>
          )}

          {/* 24-Hour X-Axis Labels */}
          <g className="insights-x-axis">
            {xTicks.map(hour => {
              const tickX = padLeft + (hour / 24) * plotWidth
              const anchor = hour === 0 ? 'start' : hour === 24 ? 'end' : 'middle'
              const label =
                hour === 0 || hour === 24
                  ? isCompact
                    ? '12a'
                    : '12 AM'
                  : isCompact
                    ? formatHour12(hour, true)
                    : `${hour % 12 || 12} ${hour < 12 ? 'AM' : 'PM'}`

              return (
                <g key={hour}>
                  <line
                    x1={tickX}
                    y1={baselineY}
                    x2={tickX}
                    y2={baselineY + 4}
                    stroke="var(--divider-line)"
                    strokeWidth="1"
                  />
                  <text
                    x={tickX}
                    y={baselineY + 18}
                    textAnchor={anchor}
                    className="insights-axis-text"
                  >
                    {label}
                  </text>
                </g>
              )
            })}
          </g>
        </svg>
      </div>

      {/* Bottom Time-Range Selector Pills + Caption */}
      <div className="insights-chart-footer">
        <div className="insights-range-bar" role="tablist" aria-label="Insights chart timeframe">
          {RANGE_OPTIONS.map(opt => (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={range === opt.id}
              className={`insights-range-pill ${range === opt.id ? 'active' : ''}`}
              onClick={() => setRange(opt.id)}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="insights-chart-meta">
          <span>
            <i className="legend-line" /> Focus activity (24h)
          </span>
          <span>
            <i className="legend-daystart" /> Day starts {formatHour12(series.dayStartHour)}
          </span>
        </div>
      </div>
    </div>
  )
})
