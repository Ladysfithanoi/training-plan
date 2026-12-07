/**
 * /api/athletes/[id]/ai-review
 * ─────────────────────────────────────────────────────────────────────────────
 * GET  — the latest reviews of this athlete (newest first, max 5) + context the
 *        UI needs (can the caller edit the block, how many athletes share it,
 *        does the meso have per-week overrides).
 * POST — run a new review: read the current meso and the last 12 weeks of log,
 *        ask Gemini, validate, store as status "proposed". Nothing in the plan
 *        changes until the coach applies it (…/ai-reviews/[reviewId]/apply).
 *        Body: { note?: string }
 */

import { requireStaff } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/server'
import { generateGeminiJson, GeminiError } from '@/lib/gemini'
import { addDaysISO, todayISO } from '@/lib/date'
import { currentWeekInPhase } from '@/lib/utils'
import { buildReviewPrompt, validateReview, REVIEW_SCHEMA } from '@/lib/aiReview'
import type { ReviewContext, ReviewSession } from '@/lib/aiReview'
import { canCoachAthlete, canEditBlock, isMissingTable, MISSING_TABLE_MESSAGE } from '@/lib/aiReviewAccess'
import type { Profile } from '@/types'

export const maxDuration = 180

const MAX_WEEKS = 12
const MAX_SESSIONS = 40

type Ctx = { params: Promise<{ id: string }> }

async function guard(athleteId: string) {
  let caller: Profile
  try { caller = await requireStaff() } catch {
    return { error: Response.json({ error: 'Forbidden' }, { status: 403 }) }
  }
  const db = createAdminClient()
  if (!(await canCoachAthlete(db, caller, athleteId))) {
    return { error: Response.json({ error: 'Bạn không phụ trách học viên này.' }, { status: 403 }) }
  }
  return { caller, db }
}

async function activeProgram(db: ReturnType<typeof createAdminClient>, athleteId: string) {
  const { data } = await db
    .from('user_programs')
    .select('id, block_id, current_phase_id, phase_start_date, start_date')
    .eq('user_id', athleteId)
    .eq('status', 'active')
    .order('assigned_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return data
}

// ── GET ───────────────────────────────────────────────────────────────────────
export async function GET(_req: Request, ctx: Ctx) {
  const { id: athleteId } = await ctx.params
  const g = await guard(athleteId)
  if ('error' in g) return g.error
  const { caller, db } = g

  const program = await activeProgram(db, athleteId)

  const { data: reviews, error } = await db
    .from('ai_plan_reviews')
    .select('id, status, proposal, applied, created_at, applied_at, reverted_at, phase_id')
    .eq('athlete_id', athleteId)
    .order('created_at', { ascending: false })
    .limit(5)

  if (error && isMissingTable(error)) {
    return Response.json({ reviews: [], setupError: MISSING_TABLE_MESSAGE, hasProgram: !!program })
  }
  if (error) return Response.json({ error: error.message }, { status: 500 })

  let sharedWith = 0
  let hasWeekOverrides = false
  if (program?.block_id) {
    const { count } = await db
      .from('user_programs')
      .select('id', { count: 'exact', head: true })
      .eq('block_id', program.block_id)
      .eq('status', 'active')
    sharedWith = count ?? 0
  }
  if (program?.current_phase_id) {
    const { count } = await db
      .from('phase_exercises')
      .select('id', { count: 'exact', head: true })
      .eq('phase_id', program.current_phase_id)
      .not('week_number', 'is', null)
    hasWeekOverrides = (count ?? 0) > 0
  }

  return Response.json({
    reviews: reviews ?? [],
    hasProgram: !!program?.current_phase_id,
    currentPhaseId: program?.current_phase_id ?? null,
    canEdit: await canEditBlock(db, caller, program?.block_id ?? null),
    // Admins and coaches may always split the block into a private copy.
    canSplit: caller.role === 'admin' || caller.role === 'coach',
    sharedWith,
    hasWeekOverrides,
  })
}

// ── POST ──────────────────────────────────────────────────────────────────────
export async function POST(request: Request, ctx: Ctx) {
  const { id: athleteId } = await ctx.params
  const g = await guard(athleteId)
  if ('error' in g) return g.error
  const { caller, db } = g

  const body = await request.json().catch(() => ({}))
  const coachNote = typeof (body as { note?: unknown }).note === 'string'
    ? (body as { note: string }).note.replace(/\s+/g, ' ').trim().slice(0, 400)
    : ''

  const program = await activeProgram(db, athleteId)
  if (!program?.current_phase_id) {
    return Response.json({ error: 'Học viên chưa được giao khối tập nào đang chạy.' }, { status: 400 })
  }

  // ── Current meso + its base rows ───────────────────────────────────────────
  const [{ data: phase }, { data: peRows, error: peErr }] = await Promise.all([
    db.from('phases')
      .select('id, name, phase_type, duration_weeks, frequency_per_week, split_days')
      .eq('id', program.current_phase_id)
      .maybeSingle(),
    db.from('phase_exercises')
      .select('id, exercise_id, day_id, target_sets, target_rep_min, target_rep_max, rir_target, sort_order, order_label, week_number, exercise:exercises(name, muscle_groups)')
      .eq('phase_id', program.current_phase_id),
  ])
  if (!phase) return Response.json({ error: 'Không tìm thấy giai đoạn hiện tại.' }, { status: 404 })
  if (peErr) return Response.json({ error: peErr.message }, { status: 500 })

  const days = (Array.isArray(phase.split_days) ? phase.split_days : [])
    .filter((d: { id?: unknown }) => typeof d?.id === 'string')
    .map((d: { id: string; label?: string }) => ({ id: d.id, label: d.label || 'Buổi tập' }))
  const dayOrder = new Map(days.map((d: { id: string }, i: number) => [d.id, i]))

  type PeRow = {
    id: string; exercise_id: string; day_id: string | null
    target_sets: number; target_rep_min: number; target_rep_max: number; rir_target: number | null
    sort_order: number | null; order_label: string | null; week_number?: number | null
    exercise: { name: string; muscle_groups: string[] | null } | { name: string; muscle_groups: string[] | null }[] | null
  }
  const plan = ((peRows ?? []) as PeRow[])
    .filter(r => (r.week_number ?? null) === null)
    .sort((a, b) =>
      ((dayOrder.get(a.day_id ?? '') ?? 99) - (dayOrder.get(b.day_id ?? '') ?? 99)) ||
      ((a.sort_order ?? 999) - (b.sort_order ?? 999)) ||
      (a.order_label ?? '').localeCompare(b.order_label ?? ''))
    .map(r => {
      const ex = Array.isArray(r.exercise) ? r.exercise[0] : r.exercise
      return {
        id: r.id, exercise_id: r.exercise_id, name: ex?.name ?? 'Bài tập', day_id: r.day_id,
        sets: r.target_sets, rep_min: r.target_rep_min, rep_max: r.target_rep_max, rir: r.rir_target,
        muscles: ex?.muscle_groups ?? [],
      }
    })

  if (plan.length === 0) {
    return Response.json({ error: 'Giai đoạn hiện tại chưa có bài tập nào để rà soát.' }, { status: 400 })
  }

  // ── Recent log ─────────────────────────────────────────────────────────────
  const since = addDaysISO(todayISO(), -MAX_WEEKS * 7)
  const { data: rawSessions, error: sErr } = await db
    .from('workout_sessions')
    .select('session_date, status, survey_performance, survey_rir_feel, survey_recovery, sets:workout_sets(exercise_id, set_number, actual_reps, weight_kg, rir, is_warmup)')
    .eq('user_id', athleteId)
    .gte('session_date', since)
    .in('status', ['completed', 'in_progress', 'skipped'])
    .order('session_date', { ascending: false })
    .limit(MAX_SESSIONS)
  if (sErr) return Response.json({ error: sErr.message }, { status: 500 })

  type RawSet = { exercise_id: string; set_number: number; actual_reps: number | null; weight_kg: number | null; rir: number | null; is_warmup: boolean }
  const sessions: ReviewSession[] = (rawSessions ?? []).map(s => ({
    date: s.session_date as string,
    status: s.status as string,
    performance: (s.survey_performance as string | null) ?? null,
    rirFeel: (s.survey_rir_feel as string | null) ?? null,
    recovery: (s.survey_recovery as string | null) ?? null,
    sets: ((s.sets ?? []) as RawSet[])
      .filter(x => !x.is_warmup)
      .map(x => ({ exercise_id: x.exercise_id, set_number: x.set_number, reps: x.actual_reps, kg: x.weight_kg, rir: x.rir })),
  }))

  const loggedSets = sessions.reduce((n, s) => n + s.sets.length, 0)
  if (loggedSets === 0) {
    return Response.json(
      { error: 'Học viên chưa ghi hiệp tập nào trong 12 tuần qua — chưa có gì để AI đọc.' },
      { status: 400 },
    )
  }

  // ── Library for swaps / additions ──────────────────────────────────────────
  const { data: libRows } = await db
    .from('exercises')
    .select('id, name, type, muscle_groups, movement_pattern:movement_patterns(name)')
    .order('name')
  const library = (libRows ?? []).map(r => {
    const mp = Array.isArray(r.movement_pattern) ? r.movement_pattern[0] : r.movement_pattern
    return {
      id: r.id as string, name: r.name as string, type: r.type as string,
      pattern: (mp as { name?: string } | null)?.name ?? null,
      muscles: Array.isArray(r.muscle_groups) ? (r.muscle_groups as string[]) : [],
    }
  })

  // ── What the coach declined before (same meso) ─────────────────────────────
  const { data: past, error: pastErr } = await db
    .from('ai_plan_reviews')
    .select('declined')
    .eq('athlete_id', athleteId)
    .eq('phase_id', program.current_phase_id)
    .order('created_at', { ascending: false })
    .limit(5)
  if (pastErr && isMissingTable(pastErr)) {
    return Response.json({ error: MISSING_TABLE_MESSAGE }, { status: 503 })
  }
  const declined = [...new Set((past ?? []).flatMap(p => (Array.isArray(p.declined) ? p.declined : []) as string[]))].slice(0, 15)

  const reviewCtx: ReviewContext = {
    phaseName: phase.name,
    phaseType: phase.phase_type,
    weekInPhase: program.phase_start_date ? currentWeekInPhase(program.phase_start_date, phase.duration_weeks) : null,
    durationWeeks: phase.duration_weeks,
    frequency: phase.frequency_per_week,
    days, plan, sessions, library, declined, coachNote,
  }

  const { system, prompt, maps } = buildReviewPrompt(reviewCtx)

  let raw: unknown
  try {
    raw = await generateGeminiJson({ system, prompt, schema: REVIEW_SCHEMA })
  } catch (err) {
    if (err instanceof GeminiError) return Response.json({ error: err.message }, { status: err.status })
    console.error('[ai-review] unexpected error:', err)
    return Response.json({ error: 'Không rà soát được bằng AI. Vui lòng thử lại.' }, { status: 500 })
  }

  const dates = sessions.map(s => s.date).sort()
  const { proposal, dropped } = validateReview(raw, maps, {
    from: dates[0] ?? null, to: dates[dates.length - 1] ?? null, sessions: sessions.length,
  })

  const { data: saved, error: saveErr } = await db
    .from('ai_plan_reviews')
    .insert({
      athlete_id: athleteId,
      block_id:   program.block_id,
      phase_id:   program.current_phase_id,
      created_by: caller.id,
      status:     proposal.nochange ? 'dismissed' : 'proposed',
      proposal:   { ...proposal, dropped },
    })
    .select('id, status, proposal, applied, created_at, applied_at, reverted_at, phase_id')
    .single()

  if (saveErr) {
    if (isMissingTable(saveErr)) return Response.json({ error: MISSING_TABLE_MESSAGE }, { status: 503 })
    return Response.json({ error: saveErr.message }, { status: 500 })
  }

  return Response.json({ review: saved }, { status: 201 })
}

