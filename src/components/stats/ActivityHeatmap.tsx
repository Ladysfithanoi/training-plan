/**
 * GitHub-style year of training: one column per week (Monday first), one cell
 * per day, shaded by how many working sets were logged that day.
 * Dates are Vietnam calendar dates (src/lib/date.ts) — never the server clock.
 */

import { addDaysISO, dayNumber, todayISO } from '@/lib/date'

export interface ActivityDay {
  /** YYYY-MM-DD */
  date: string
  /** Working sets logged that day (0 = trained but nothing logged). */
  sets: number
}

const WEEKS = 53
const DOW = ['T2', '', 'T4', '', 'T6', '', 'CN']
const MONTHS = ['Th1', 'Th2', 'Th3', 'Th4', 'Th5', 'Th6', 'Th7', 'Th8', 'Th9', 'Th10', 'Th11', 'Th12']

/** 0 = Monday … 6 = Sunday, for a YYYY-MM-DD string. */
function weekdayMon0(iso: string): number {
  const [y, m, d] = iso.split('-').map(Number)
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7
}

function level(sets: number, trained: boolean): number {
  if (!trained) return 0
  if (sets <= 0) return 1
  if (sets < 10) return 1
  if (sets < 18) return 2
  if (sets < 26) return 3
  return 4
}

const LEVEL_CLASS = [
  'bg-ink/[0.06]',
  'bg-amber/30',
  'bg-amber/55',
  'bg-amber/80',
  'bg-amber',
]

export function ActivityHeatmap({ days }: { days: ActivityDay[] }) {
  const byDate = new Map<string, number>()
  for (const d of days) byDate.set(d.date, (byDate.get(d.date) ?? 0) + d.sets)

  const today = todayISO()
  // Grid starts on the Monday WEEKS-1 weeks before this week's Monday.
  const thisMonday = addDaysISO(today, -weekdayMon0(today))
  const start = addDaysISO(thisMonday, -(WEEKS - 1) * 7)

  const columns: { date: string; inFuture: boolean }[][] = []
  for (let w = 0; w < WEEKS; w++) {
    const col = []
    for (let d = 0; d < 7; d++) {
      const date = addDaysISO(start, w * 7 + d)
      col.push({ date, inFuture: dayNumber(date) > dayNumber(today) })
    }
    columns.push(col)
  }

  const trainedDays = [...byDate.keys()].filter(d => d >= start && d <= today).length

  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-sm font-semibold text-ink">Lịch tập 12 tháng</p>
        <p className="text-xs text-ink/45">{trainedDays} ngày có tập</p>
      </div>
      <div className="overflow-x-auto pb-1">
        <div className="inline-flex flex-col gap-1">
          {/* Month labels */}
          <div className="ml-6 flex gap-[3px] text-[9px] text-ink/40">
            {columns.map((col, i) => {
              const first = col[0].date
              const prevMonth = i > 0 ? columns[i - 1][0].date.slice(5, 7) : ''
              const m = first.slice(5, 7)
              return (
                <span key={i} className="w-[11px] shrink-0 overflow-visible whitespace-nowrap">
                  {m !== prevMonth ? MONTHS[Number(m) - 1] : ''}
                </span>
              )
            })}
          </div>
          <div className="flex gap-[3px]">
            <div className="flex w-5 flex-col gap-[3px] text-[9px] text-ink/40">
              {DOW.map((l, i) => <span key={i} className="h-[11px] leading-[11px]">{l}</span>)}
            </div>
            {columns.map((col, i) => (
              <div key={i} className="flex flex-col gap-[3px]">
                {col.map(cell => {
                  const sets = byDate.get(cell.date)
                  const lv = level(sets ?? 0, sets !== undefined)
                  return (
                    <span
                      key={cell.date}
                      title={cell.inFuture ? '' : `${cell.date.split('-').reverse().join('/')}: ${sets === undefined ? 'không tập' : `${sets} hiệp`}`}
                      className={`h-[11px] w-[11px] rounded-[2px] ${cell.inFuture ? 'bg-transparent' : LEVEL_CLASS[lv]}`}
                    />
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      </div>
      <div className="flex items-center justify-end gap-1 text-[9px] text-ink/40">
        Ít
        {LEVEL_CLASS.map((c, i) => <span key={i} className={`h-[10px] w-[10px] rounded-[2px] ${c}`} />)}
        Nhiều
      </div>
    </div>
  )
}
