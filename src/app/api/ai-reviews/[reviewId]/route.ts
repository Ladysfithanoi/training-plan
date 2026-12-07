/**
 * POST /api/ai-reviews/[reviewId]
 * ─────────────────────────────────────────────────────────────────────────────
 * Act on a stored AI review.
 *   { action: 'apply', changeIds: string[], mode?: 'split' | 'shared' }
 *       — apply the ticked changes to the meso's base rows, keeping what is
 *       needed to undo each one.
 *         mode 'shared': change the block itself (every athlete on it).
 *         mode 'split' : first copy the block for THIS athlete only — move them
 *                        and their logged sessions onto the copy — then change
 *                        the copy. Other athletes keep the original block.
 *       Someone who cannot edit the block (not its author / admin) can still
 *       split: the copy is theirs.
 *   { action: 'revert' }  — undo an applied review, newest change first. It
 *       does not undo a split; the athlete stays on their own copy.
 *   { action: 'dismiss' } — close a proposal without changing anything.
 *
 * Uses the service-role client after the access checks. Logged sets are never
 * changed; a split only re-points this athlete's sessions to the copied mesos.
 */

import { requireStaff } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/server'
import { insertPhaseExercises } from '@/lib/phaseExerciseInsert'
import { orderLabelFor } from '@/lib/aiBlock'
import { declinedDescriptions } from '@/lib/aiReview'
import type { ReviewChange, ReviewProposal } from '@/lib/aiReview'
import { canCoachAthlete, canEditBlock, isMissingTable, MISSING_TABLE_MESSAGE } from '@/lib/aiReviewAccess'
import { copyBlock, CopyBlockError } from '@/lib/copyBlock'
import type { CopyBlockResult } from '@/lib/copyBlock'
import { resolveUniqueName } from '@/lib/blockName'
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
  const body = (await request.json().catch(() => ({}))) as { action?: string; changeIds?: unknown; mode?: string }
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

  const isBlockEditor = await canEditBlock(db, caller, review.block_id)

  // ── Revert ─────────────────────────────────────────────────────────────────
  if (body.action === 'revert') {
    if (!isBlockEditor) {
      return Response.json(
        { error: 'Chỉ người tạo khối tập (hoặc quản trị viên) mới hoàn tác được.' },
        { status: 403 },
      )
    }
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
    .select('id, block_id, current_phase_id')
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

  // ── Shared block → split it for this athlete, or change it for everyone ───
  const { count: activeOnBlock } = await db
    .from('user_programs')
    .select('id', { count: 'exact', head: true })
    .eq('block_id', review.block_id)
    .eq('status', 'active')
  const shared = (activeOnBlock ?? 0) > 1
  const canAuthor = caller.role === 'admin' || caller.role === 'coach'

  // Not the block's author → the only option is a private copy.
  const split = !isBlockEditor || (shared && body.mode !== 'shared')
  if (!split && !isBlockEditor) {
    return Response.json({ error: 'Bạn không có quyền sửa khối tập này.' }, { status: 403 })
  }
  if (split && !canAuthor) {
    return Response.json({ error: 'Tài khoản trải nghiệm không tạo được khối tập riêng.' }, { status: 403 })
  }

  let phaseId = review.phase_id as string
  let targets = chosen
  let splitInfo: (CopyBlockResult & { name: string; fromBlockId: string }) | null = null

  if (split) {
    try {
      splitInfo = await splitBlockForAthlete(db, {
        blockId:       review.block_id as string,
        athleteId:     review.athlete_id as string,
        userProgramId: program.id as string,
        callerId:      caller.id,
      })
    } catch (err) {
      const msg = err instanceof CopyBlockError ? err.message : 'Không tách được khối tập riêng.'
      console.error('[ai-review apply] split failed:', err)
      return Response.json({ error: msg }, { status: 500 })
    }
    phaseId = splitInfo.phaseIdMap.get(phaseId) ?? phaseId
    targets = chosen.map(c => ({
      ...c,
      phase_exercise_id: c.phase_exercise_id ? (splitInfo!.peIdMap.get(c.phase_exercise_id) ?? null) : null,
      day_id:            c.day_id ? (splitInfo!.dayKeyMap.get(c.day_id) ?? null) : null,
    }))
    // The review now belongs to the athlete's own copy (revert + "stale" check).
    await db.from('ai_plan_reviews').update({
      block_id: splitInfo.blockId,
      phase_id: phaseId,
      proposal: { ...proposal, split: { fromBlockId: splitInfo.fromBlockId, blockId: splitInfo.blockId, name: splitInfo.name } },
    }).eq('id', reviewId)
  }

  const undo: Undo[] = []
  const applied: string[] = []
  const failed: string[] = []

  for (const c of targets) {
    try {
      const step = await applyChange(db, phaseId, c)
      undo.push(step)
      applied.push(c.id)
    } catch (err) {
      console.error(`[ai-review apply] ${c.id} failed:`, err)
      failed.push(c.id)
    }
  }

  if (applied.length === 0) {
    return Response.json(
      {
        error: 'Không áp dụng được thay đổi nào — giáo án có thể đã bị sửa sau khi rà soát. Hãy chạy rà soát mới.' +
          (splitInfo ? ` (Học viên đã được chuyển sang khối riêng "${splitInfo.name}".)` : ''),
      },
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
  return Response.json({ ...json, failed, split: splitInfo ? { blockId: splitInfo.blockId, name: splitInfo.name } : null })
}

/**
 * Copy a shared block for one athlete and move them onto it. The copy belongs
 * to the athlete's coach (profiles.created_by), so an admin splitting a coach's
 * student does not lock that coach out of it; staff reviewing their own
 * training own their copy. Their active
 * program points at the copy (same meso, same start dates) and every session
 * they logged in the block's mesos is re-pointed to the copied meso, so the
 * logging screens keep showing their history.
 */
async function splitBlockForAthlete(
  db: ReturnType<typeof createAdminClient>,
  args: { blockId: string; athleteId: string; userProgramId: string; callerId: string },
) {
  const [{ data: block }, { data: athlete }, { data: names }] = await Promise.all([
    db.from('training_blocks').select('name, description').eq('id', args.blockId).single(),
    db.from('profiles').select('full_name, email, created_by').eq('id', args.athleteId).single(),
    db.from('training_blocks').select('name'),
  ])
  const who = athlete?.full_name?.trim() || athlete?.email?.split('@')[0] || 'học viên'
  const name = resolveUniqueName(`${block?.name ?? 'Khối tập'} (${who})`, names ?? [])

  const ownerId = args.athleteId === args.callerId
    ? args.callerId
    : ((athlete?.created_by as string | null) ?? args.callerId)
  const copy = await copyBlock(db, args.blockId, name, block?.description ?? null, ownerId)

  const { data: up } = await db
    .from('user_programs')
    .select('current_phase_id')
    .eq('id', args.userProgramId)
    .single()
  const newPhase = up?.current_phase_id ? copy.phaseIdMap.get(up.current_phase_id) ?? null : null

  const { error: upErr } = await db
    .from('user_programs')
    .update({ block_id: copy.blockId, current_phase_id: newPhase })
    .eq('id', args.userProgramId)
  if (upErr) {
    await db.from('training_blocks').delete().eq('id', copy.blockId)
    throw new CopyBlockError(`Không chuyển được học viên sang khối riêng: ${upErr.message}`)
  }

  for (const [oldPhase, nextPhase] of copy.phaseIdMap) {
    const { error } = await db
      .from('workout_sessions')
      .update({ phase_id: nextPhase })
      .eq('user_id', args.athleteId)
      .eq('phase_id', oldPhase)
    if (error) console.error('[ai-review split] moving sessions failed:', error)
  }

  return { ...copy, name, fromBlockId: args.blockId }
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
