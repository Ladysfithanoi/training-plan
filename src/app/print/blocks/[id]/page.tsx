/**
 * Printable training block — /print/blocks/[id]
 * ─────────────────────────────────────────────────────────────────────────────
 * A clean page of the whole block (every meso → every session → exercises with
 * sets × reps, RIR, STT and the coach's note) for the coach to print or "Save
 * as PDF" and hand to an athlete. Lives outside /admin so the sidebar is not
 * part of the printout.
 *
 * Shows the base ("Gốc") rows of each meso; weeks customised separately are
 * listed underneath their meso.
 */

import { notFound, redirect } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { PrintButton } from './PrintButton'

export const dynamic = 'force-dynamic'

export async function generateMetadata() {
  return { title: 'In giáo án' }
}

const PHASE_TYPE_VI: Record<string, string> = {
  training:    'Tập luyện',
  maintenance: 'Duy trì',
  active_rest: 'Nghỉ tích cực',
}

type Ex = { name: string; type: string } | { name: string; type: string }[] | null
type PeRow = {
  id: string; phase_id: string; day_id: string | null
  target_sets: number; target_rep_min: number; target_rep_max: number; rir_target: number | null
  order_label: string | null; sort_order: number | null; notes: string | null
  week_number?: number | null; is_warmup?: boolean | null; target_percentage_1rm?: number | null
  exercise: Ex
}

function sortRows(a: PeRow, b: PeRow) {
  return ((a.sort_order ?? 999) - (b.sort_order ?? 999)) ||
    (a.order_label ?? '').localeCompare(b.order_label ?? '')
}

export default async function PrintBlockPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect('/login')

  const { data: block } = await supabase
    .from('training_blocks')
    .select('id, name, description, phases(id, name, phase_type, phase_order, duration_weeks, frequency_per_week, rep_ranges, split_days)')
    .eq('id', id)
    .maybeSingle()
  if (!block) notFound()

  const phases = [...(block.phases ?? [])].sort((a, b) => a.phase_order - b.phase_order)
  const phaseIds = phases.map(p => p.id)

  const { data: rows } = phaseIds.length > 0
    ? await supabase
        .from('phase_exercises')
        .select('*, exercise:exercises(name, type)')
        .in('phase_id', phaseIds)
    : { data: [] as PeRow[] }

  const byPhase = new Map<string, PeRow[]>()
  for (const r of (rows ?? []) as PeRow[]) {
    const list = byPhase.get(r.phase_id) ?? []
    list.push(r)
    byPhase.set(r.phase_id, list)
  }

  const totalWeeks = phases.reduce((n, p) => n + (p.duration_weeks ?? 0), 0)

  return (
    <div className="mx-auto max-w-4xl bg-white px-6 py-8 text-ink print:max-w-none print:px-0 print:py-0">
      <style>{`@page { size: A4; margin: 14mm; } @media print { body { background: #fff !important; } }`}</style>

      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-widest text-amber">Giáo án tập luyện</p>
          <h1 className="text-2xl font-bold">{block.name}</h1>
          {block.description && <p className="mt-1 text-sm text-ink/60">{block.description}</p>}
          <p className="mt-1 text-xs text-ink/45">
            {phases.length} giai đoạn{totalWeeks > 0 ? ` · ${totalWeeks} tuần` : ''}
          </p>
        </div>
        <PrintButton />
      </div>

      {phases.length === 0 && <p className="text-sm text-ink/50">Khối tập này chưa có giai đoạn nào.</p>}

      <div className="space-y-8">
        {phases.map(phase => {
          const all = byPhase.get(phase.id) ?? []
          const base = all.filter(r => (r.week_number ?? null) === null)
          const overrideWeeks = [...new Set(all.map(r => r.week_number).filter((w): w is number => w != null))].sort((a, b) => a - b)
          const splitDays = (Array.isArray(phase.split_days) ? phase.split_days : []) as { id: string; label: string }[]
          const groups = splitDays.length > 0
            ? [
                ...splitDays.map(d => ({ label: d.label, rows: base.filter(r => r.day_id === d.id).sort(sortRows) })),
                { label: 'Chưa gán buổi', rows: base.filter(r => !splitDays.some(d => d.id === r.day_id)).sort(sortRows) },
              ].filter(g => g.rows.length > 0)
            : [{ label: 'Buổi tập', rows: base.sort(sortRows) }].filter(g => g.rows.length > 0)
          const repRanges = (Array.isArray(phase.rep_ranges) ? phase.rep_ranges : []) as { min: number; max: number }[]

          return (
            <section key={phase.id} className="break-inside-avoid-page">
              <div className="mb-3 border-b-2 border-ink pb-1.5">
                <h2 className="text-lg font-bold">{phase.name}</h2>
                <p className="text-xs text-ink/55">
                  {PHASE_TYPE_VI[phase.phase_type] ?? phase.phase_type} · {phase.duration_weeks} tuần · {phase.frequency_per_week} buổi/tuần
                  {repRanges.length > 0 ? ` · vùng reps ${repRanges.map(r => `${r.min}–${r.max}`).join(', ')}` : ''}
                </p>
              </div>

              {groups.length === 0 && <p className="text-xs text-ink/45">Chưa có bài tập.</p>}

              <div className="space-y-4">
                {groups.map(g => (
                  <div key={g.label} className="break-inside-avoid">
                    <p className="mb-1 text-sm font-semibold">{g.label}</p>
                    <table className="w-full border-collapse text-xs">
                      <thead>
                        <tr className="border-b border-ink/30 text-left text-[10px] uppercase tracking-wide text-ink/55">
                          <th className="w-10 py-1 pr-2">STT</th>
                          <th className="py-1 pr-2">Bài tập</th>
                          <th className="w-14 py-1 pr-2 text-center">Hiệp</th>
                          <th className="w-16 py-1 pr-2 text-center">Reps</th>
                          <th className="w-12 py-1 pr-2 text-center">RIR</th>
                          <th className="py-1">Ghi chú</th>
                        </tr>
                      </thead>
                      <tbody>
                        {g.rows.map(r => {
                          const ex = Array.isArray(r.exercise) ? r.exercise[0] : r.exercise
                          const extras = [
                            r.is_warmup ? 'Khởi động' : null,
                            r.target_percentage_1rm ? `${r.target_percentage_1rm}% 1RM` : null,
                          ].filter(Boolean).join(' · ')
                          return (
                            <tr key={r.id} className="border-b border-ink/10 align-top">
                              <td className="py-1.5 pr-2 font-bold">{r.order_label ?? '—'}</td>
                              <td className="py-1.5 pr-2 font-medium">{ex?.name ?? '—'}</td>
                              <td className="py-1.5 pr-2 text-center tabular-nums">{r.target_sets}</td>
                              <td className="py-1.5 pr-2 text-center tabular-nums">{r.target_rep_min}–{r.target_rep_max}</td>
                              <td className="py-1.5 pr-2 text-center tabular-nums">{r.rir_target ?? '—'}</td>
                              <td className="py-1.5 text-ink/70">
                                {[extras, r.notes].filter(Boolean).join(' — ')}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                ))}
              </div>

              {overrideWeeks.length > 0 && (
                <p className="mt-2 text-[11px] text-ink/50">
                  Tuần {overrideWeeks.join(', ')} có chỉnh riêng so với bản trên — xem chi tiết trong app.
                </p>
              )}
            </section>
          )
        })}
      </div>

      <p className="mt-10 text-center text-[10px] text-ink/35">Training Plan</p>
    </div>
  )
}
