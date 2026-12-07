/**
 * POST /api/ai-reviews/[reviewId]
 * ─────────────────────────────────────────────────────────────────────────────
 * Act on a stored AI review.
 *   { action: 'apply', changeIds: string[] } — apply the ticked changes to the
 *       meso's base rows, keeping what is needed to undo each one.
 *   { action: 'revert' }  — undo an applied review, newest change first.
 *   { action: 'dismiss' } — close a proposal without changing anything.
 *
 * Changes land in the shared block, so applying / reverting needs edit rights
 * on the block (admin or its author). Uses the service-role client after those
 * checks; workout logs are never touched.
 */

import { requireStaff } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/server'
import { insertPhaseExercises } from '@/lib/phaseExerciseInsert'
import { orderLabelFor } from '@/lib/aiBlock'
import { declinedDescriptions } from '@/lib/aiReview'
import type { ReviewChange, ReviewProposal } from '@/lib/aiReview'
import { canCoachAthlete, canEditBlock, isMissingTable, MISSING_TABLE_MESSAGE } from '@/lib/aiReviewAccess'
import type { Profile } from '@/types'

type Ctx = { params: Promise<{ reviewId: string }> }

type Undo =
  | { kind: 'update'; id: string; fields: Record<string, unknown> }
  | { kind: 'insert'; row: Record<string, unknown> }
  | { kind: 'delete'; id: string }

const REVIEW_COLS = 'id, athlete_id, block_id, phase_id, status, proposal, applied, undo, created_at, applied_at, reverted_at'

export async function POST(request: Request, ctx: Ctx) {
  let caller: Profile
  try { caller = await requireStaff() } catch {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }

  const { reviewId } = await ctx.params
  const body = (await request.json().catch(() => ({}))) as { action?: string; changeIds?: unknown }
  const db = createAdminClient()

  const { data: review, error } = await db.from('ai_plan_reviews').select(REVIEW_COLS).eq('id', reviewId).maybeSingle()
  if (error && isMissingTable(error)) return Response.json({ error: MISSING_TABLE_MESSAGE }, { status: 503 })
  if (error) return Response.json({ error: error.message }, { status: 500 })
  if (!review) return Response.json({ error: 'Không tìm thấy bản rà soát.' }, { status: 404 })

  if (!(await canCoachAthlete(db, caller, review.athlete_id))) {
    return Response.json({ error: 'Bạn không phụ trách học viên này.' }, { status: 403 })
  }

  const proposal = review.proposal as ReviewProposal
  const respond = async () => {
    const { data } = await db.from('ai_plan_reviews')
      .select('id, status, proposal, applied, created_at, applied_at, reverted_at, phase_id')
      .eq('id', reviewId).single()
    return Response.json({ review: data })
  }

  // ── Dismiss ────────────────────────────────────────────────────────────────
  if (body.action === 'dismiss') {
    if (review.status !== 'proposed') return Response.json({ error: 'Bản rà soát này đã được xử lý.' }, { status: 409 })
    await db.from('ai_plan_reviews').update({
      status: 'dismissed',
      declined: declinedDescriptions(proposal.changes ?? [], []),
    }).eq('id', reviewId)
    return respond()
  }

  if (body.action !== 'apply' && body.action !== 'revert') {
    return Response.json({ error: 'action phải là apply, revert hoặc dismiss.' }, { status: 400 })
  }

  if (!(await canEditBlock(db, caller, review.block_id))) {
    return Response.json(
      { error: 'Chỉ người tạo khối tập (hoặc quản trị viên) mới áp dụng được thay đổi vào khối tập này.' },
      { status: 403 },
    )
  }

  // ── Revert ─────────────────────────────────────────────────────────────────
  if (body.action === 'revert') {
    if (review.status !== 'applied') return Response.json({ error: 'Chỉ hoàn tác được bản đã áp dụng.' }, { status: 409 })
    const steps = (Array.isArray(review.undo) ? review.undo : []) as Undo[]
    for (const step of [...steps].reverse()) {
      if (step.kind === 'update') {
        const { error: e } = await db.from('phase_exercises').update(step.fields).eq('id', step.id)
        if (e) console.error('[ai-review revert] update failed:', e)
      } else if (step.kind === 'delete') {
        const { error: e } = await db.from('phase_exercises').delete().eq('id', step.id)
        if (e) console.error('[ai-review revert] delete failed:', e)
      } else {
        const { error: e } = await insertPhaseExercises(
          async rows => (await db.from('phase_exercises').insert(rows)).error,
          [step.row],
        )
        if (e) console.error('[ai-review revert] re-insert failed:', e)
      }
    }
    await db.from('ai_plan_reviews').update({ status: 'reverted', reverted_at: new Date().toISOString() }).eq('id', reviewId)
    return respond()
  }

  // ── Apply ──────────────────────────────────────────────────────────────────
  if (review.status !== 'proposed') return Response.json({ error: 'Bản rà soát này đã được xử lý.' }, { status: 409 })

  const wanted = new Set(Array.isArray(body.changeIds) ? body.changeIds.filter((x): x is string => typeof x === 'string') : [])
  const chosen = (proposal.changes ?? []).filter(c => wanted.has(c.id))
  if (chosen.length === 0) return Response.json({ error: 'Chưa chọn thay đổi nào để áp dụng.' }, { status: 400 })

  // The meso must still be the one the review read.
  const { data: program } = await db
    .from('user_programs')
    .select('current_phase_id')
    .eq('user_id', review.athlete_id)
    .eq('status', 'active')
    .order('assigned_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!program || program.current_phase_id !== review.phase_id) {
    return Response.json(
      { error: 'Học viên đã chuyển sang giai đoạn khác — hãy chạy rà soát mới.' },
      { status: 409 },
    )
  }

  const undo: Undo[] = []
  const applied: string[] = []
  const failed: string[] = []

  for (const c of chosen) {
    try {
      const step = await applyChange(db, review.phase_id as string, c)
      undo.push(step)
      applied.push(c.id)
    } catch (err) {
      console.error(`[ai-review apply] ${c.id} failed:`, err)
      failed.push(c.id)
    }
  }

  if (applied.length === 0) {
    return Response.json(
      { error: 'Không áp dụng được thay đổi nào — giáo án có thể đã bị sửa sau khi rà soát. Hãy chạy rà soát mới.' },
      { status: 409 },
    )
  }

  await db.from('ai_plan_reviews').update({
    status:     'applied',
    applied,
    undo,
    declined:   declinedDescriptions(proposal.changes ?? [], applied),
    applied_at: new Date().toISOString(),
  }).eq('id', reviewId)

  const res = await respond()
  const json = await res.json()
  return Response.json({ ...json, failed })
}

/** Apply one change; returns what undoes it. Throws when the row is gone. */
async function applyChange(
  db: ReturnType<typeof createAdminClient>,
  phaseId: string,
  c: ReviewChange,
): Promise<Undo> {
  if (c.type === 'add') {
    // Next STT letter and position in that day (base rows only).
    let q = db.from('phase_exercises').select('sort_order, week_number').eq('phase_id', phaseId)
    q = c.day_id ? q.eq('day_id', c.day_id) : q.is('day_id', null)
    const { data: dayRows } = await q
    const base = (dayRows ?? []).filter(r => (r.week_number ?? null) === null)
    const nextSort = base.reduce((m, r) => Math.max(m, (r.sort_order as number | null) ?? 0), 0) + 1
    const id = crypto.randomUUID()
    const { error } = await insertPhaseExercises(
      async rows => (await db.from('phase_exercises').insert(rows)).error,
      [{
        id,
        phase_id:       phaseId,
        exercise_id:    c.exercise_id,
        target_sets:    c.after.sets ?? 3,
        target_rep_min: c.after.rep_min ?? 8,
        target_rep_max: c.after.rep_max ?? 12,
        rir_target:     c.after.rir ?? 2,
        notes:          null,
        day_of_week:    null,
        day_id:         c.day_id,
        order_label:    orderLabelFor(base.length),
        loading_style:  'horizontal',
        sort_order:     nextSort,
        week_number:    null,
        is_amrap:       false,
        is_warmup:      false,
        target_percentage_1rm: null,
      }],
    )
    if (error) throw new Error(error.message ?? 'insert failed')
    return { kind: 'delete', id }
  }

  const { data: row, error } = await db
    .from('phase_exercises')
    .select('*')
    .eq('id', c.phase_exercise_id as string)
    .eq('phase_id', phaseId)
    .maybeSingle()
  if (error || !row) throw new Error('row not found')

  if (c.type === 'remove') {
    const { error: delErr } = await db.from('phase_exercises').delete().eq('id', row.id)
    if (delErr) throw new Error(delErr.message)
    const { created_at: _ca, ...rest } = row as Record<string, unknown>
    void _ca
    return { kind: 'insert', row: rest }
  }

  const patch: Record<string, unknown> = {}
  if (c.type === 'swap') patch.exercise_id = c.exercise_id
  if (c.after.sets !== undefined) patch.target_sets = c.after.sets
  if (c.after.rep_min !== undefined) patch.target_rep_min = c.after.rep_min
  if (c.after.rep_max !== undefined) patch.target_rep_max = c.after.rep_max
  if (c.after.rir !== undefined && c.after.rir !== null) patch.rir_target = c.after.rir

  const original: Record<string, unknown> = {}
  for (const k of Object.keys(patch)) original[k] = (row as Record<string, unknown>)[k]

  const { error: upErr } = await db.from('phase_exercises').update(patch).eq('id', row.id)
  if (upErr) throw new Error(upErr.message)
  return { kind: 'update', id: row.id as string, fields: original }
}
