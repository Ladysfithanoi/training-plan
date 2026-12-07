'use client'

/**
 * Front + back body diagram shaded by how many working sets each muscle region
 * got. The figure is a simple schematic drawn for this app (not anatomical art):
 * each region is one shape, mirrored left/right.
 */

import { useMemo, useState } from 'react'
import { cn } from '@/lib/utils'
import { computeRegionLoad, untrainedRegions, REGIONS, REGION_VI } from '@/lib/muscleMap'
import type { MuscleRegion, MuscleWork, RegionLoad } from '@/lib/muscleMap'
import { addDaysISO, todayISO } from '@/lib/date'

// ─── Geometry (viewBox 0 0 100 210, mirrored around x = 50) ──────────────────

type Shape =
  | { e: [number, number, number, number] }   // ellipse cx, cy, rx, ry
  | { d: string }                             // path, left side only

const mirrorPath = (d: string) =>
  d.replace(/(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/g, (_, x, y) => `${(100 - Number(x)).toFixed(1)},${y}`)

/** Shapes per region, drawn on the left half and mirrored to the right. */
const FRONT: Partial<Record<MuscleRegion, Shape[]>> = {
  traps:      [{ d: 'M45,27 L39,31 L44,32 Z' }],
  front_delt: [{ e: [35, 37, 5.5, 5.5] }],
  side_delt:  [{ e: [29.5, 41, 3.2, 6] }],
  chest:      [{ d: 'M49.5,32 L39,32 Q33,36 35,45 Q42,50 49.5,47 Z' }],
  biceps:     [{ e: [28, 55, 4.2, 9] }],
  forearms:   [{ e: [25, 77, 3.8, 10] }],
  abs:        [{ d: 'M44,51 L49.5,51 L49.5,83 L45,83 Q43,70 44,51 Z' }],
  obliques:   [{ d: 'M43,52 Q38,60 39,78 L44,84 Q42,68 43,52 Z' }],
  quads:      [{ e: [40, 117, 7, 21] }],
  adductors:  [{ e: [46.5, 108, 3, 12] }],
  calves:     [{ e: [40.5, 165, 4.5, 14] }],
}

const BACK: Partial<Record<MuscleRegion, Shape[]>> = {
  traps:      [{ d: 'M50,24 L41,32 L45,50 L50,54 Z' }],
  rear_delt:  [{ e: [34.5, 37.5, 5.5, 5.5] }],
  side_delt:  [{ e: [29.5, 41, 3.2, 6] }],
  lats:       [{ d: 'M44.5,46 Q35,49 36,66 Q41,76 48,74 L49,58 Z' }],
  triceps:    [{ e: [28, 55, 4.2, 9] }],
  forearms:   [{ e: [25, 77, 3.8, 10] }],
  lower_back: [{ d: 'M45,74 L49.5,76 L49.5,88 L44,88 Z' }],
  glutes:     [{ e: [43, 99, 7, 8.5] }],
  hamstrings: [{ e: [41, 124, 6.5, 17] }],
  calves:     [{ e: [41, 164, 5.5, 14] }],
}

/** The grey silhouette underneath (head, torso, limbs). */
function Silhouette() {
  return (
    <g className="fill-ink/[0.06] stroke-ink/15" strokeWidth={0.5}>
      <ellipse cx={50} cy={13} rx={7.5} ry={9.5} />
      <rect x={45.5} y={21} width={9} height={6} rx={2} />
      <path d="M36,30 Q50,26 64,30 L67,48 Q65,70 63,90 L37,90 Q35,70 33,48 Z" />
      <path d="M36,30 Q29,33 27,44 L23,66 L21,90 L28,90 L31,66 L35,46 Z" />
      <path d={mirrorPath('M36,30 Q29,33 27,44 L23,66 L21,90 L28,90 L31,66 L35,46 Z')} />
      <ellipse cx={24} cy={94} rx={3.5} ry={4.5} />
      <ellipse cx={76} cy={94} rx={3.5} ry={4.5} />
      <path d="M37,88 L49.5,92 L48,140 L46,182 L35,182 L33,140 Z" />
      <path d={mirrorPath('M37,88 L49.5,92 L48,140 L46,182 L35,182 L33,140 Z')} />
      <ellipse cx={40} cy={190} rx={6} ry={4} />
      <ellipse cx={60} cy={190} rx={6} ry={4} />
    </g>
  )
}

function shade(load: number, max: number): string {
  if (!load) return 'rgba(20, 17, 14, 0.07)'
  // brand amber #B5651E, from light to strong
  const a = 0.25 + 0.75 * Math.min(1, load / Math.max(max, 1))
  return `rgba(181, 101, 30, ${a.toFixed(2)})`
}

function Figure({
  shapes, load, max, label, onHover,
}: {
  shapes: Partial<Record<MuscleRegion, Shape[]>>
  load: RegionLoad
  max: number
  label: string
  onHover: (r: MuscleRegion | null) => void
}) {
  return (
    <figure className="flex flex-col items-center gap-1">
      <svg viewBox="0 0 100 200" className="h-56 w-auto" role="img" aria-label={label}>
        <Silhouette />
        {(Object.keys(shapes) as MuscleRegion[]).map(region =>
          shapes[region]!.flatMap((s, i) => {
            const fill = shade(load[region] ?? 0, max)
            const common = {
              fill,
              stroke: 'rgba(20,17,14,0.25)',
              strokeWidth: 0.4,
              onMouseEnter: () => onHover(region),
              onMouseLeave: () => onHover(null),
              onClick: () => onHover(region),
              style: { cursor: 'pointer' },
            }
            if ('e' in s) {
              const [cx, cy, rx, ry] = s.e
              return [
                <ellipse key={`${region}${i}l`} cx={cx} cy={cy} rx={rx} ry={ry} {...common} />,
                <ellipse key={`${region}${i}r`} cx={100 - cx} cy={cy} rx={rx} ry={ry} {...common} />,
              ]
            }
            return [
              <path key={`${region}${i}l`} d={s.d} {...common} />,
              <path key={`${region}${i}r`} d={mirrorPath(s.d)} {...common} />,
            ]
          }),
        )}
      </svg>
      <figcaption className="text-[10px] font-semibold uppercase tracking-widest text-ink/40">{label}</figcaption>
    </figure>
  )
}

export interface BodyMapEntry extends MuscleWork {
  /** YYYY-MM-DD (Vietnam date) the sets were logged. */
  date: string
}

const PERIODS = [
  { days: 7,   label: '7 ngày' },
  { days: 28,  label: '4 tuần' },
  { days: 84,  label: '12 tuần' },
]

/**
 * Body map with a period picker. `entries` = logged working sets grouped by
 * (session date, exercise).
 */
export function BodyMap({ entries, title = 'Bản đồ nhóm cơ' }: { entries: BodyMapEntry[]; title?: string }) {
  const [days, setDays] = useState(7)
  const [hover, setHover] = useState<MuscleRegion | null>(null)

  const load = useMemo(() => {
    const from = addDaysISO(todayISO(), -(days - 1))
    return computeRegionLoad(entries.filter(e => e.date >= from))
  }, [entries, days])

  const max = Math.max(0, ...REGIONS.map(r => load[r] ?? 0))
  const untrained = untrainedRegions(load)
  const ranked = REGIONS.filter(r => (load[r] ?? 0) > 0).sort((a, b) => (load[b] ?? 0) - (load[a] ?? 0))

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold text-ink">{title}</p>
        <div className="flex gap-1">
          {PERIODS.map(p => (
            <button
              key={p.days}
              type="button"
              onClick={() => setDays(p.days)}
              className={cn(
                'rounded-lg border px-2.5 py-1 text-xs font-semibold transition-colors',
                days === p.days ? 'border-amber bg-amber/10 text-amber' : 'border-ink/15 text-ink/55 hover:text-ink',
              )}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-start justify-center gap-6">
        <Figure shapes={FRONT} load={load} max={max} label="Mặt trước" onHover={setHover} />
        <Figure shapes={BACK} load={load} max={max} label="Mặt sau" onHover={setHover} />
        <div className="min-w-[180px] flex-1 space-y-3 text-xs">
          <p className="h-4 text-ink/60">
            {hover
              ? <><span className="font-semibold text-ink">{REGION_VI[hover]}</span>: {(load[hover] ?? 0).toFixed(1)} hiệp</>
              : 'Chạm vào một nhóm cơ để xem số hiệp.'}
          </p>
          {ranked.length > 0 && (
            <ul className="space-y-1">
              {ranked.slice(0, 6).map(r => (
                <li key={r} className="flex justify-between gap-3 text-ink/70">
                  <span>{REGION_VI[r]}</span>
                  <span className="font-mono tabular-nums text-ink">{(load[r] ?? 0).toFixed(1)}</span>
                </li>
              ))}
            </ul>
          )}
          {ranked.length === 0 ? (
            <p className="text-ink/40">Chưa có hiệp nào được ghi trong khoảng này.</p>
          ) : untrained.length > 0 && (
            <div className="rounded-lg border border-amber/30 bg-amber/5 px-3 py-2">
              <p className="font-semibold text-amber">Chưa tập tới</p>
              <p className="text-ink/60 mt-0.5">{untrained.map(r => REGION_VI[r]).join(' · ')}</p>
            </div>
          )}
          <p className="text-[10px] text-ink/35 leading-snug">
            Nhóm cơ chính của bài tính 1 hiệp, nhóm phụ tính 0,5. Đọc từ cột “nhóm cơ” trong Kho bài tập.
          </p>
        </div>
      </div>
    </div>
  )
}
