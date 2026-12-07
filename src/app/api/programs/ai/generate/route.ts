/**
 * POST /api/programs/ai/generate
 * ─────────────────────────────────────────────────────────────────────────────
 * "Tạo bằng AI", step 1: turn the coach's answers into a training-block plan.
 * Nothing is written to the database here — the plan is returned for preview
 * and only saved by POST /api/programs/ai/create once the coach confirms.
 *
 * Body:     { answers: AiBlockAnswers, revise?: { plan: AiPlan, instruction: string } }
 *           With `revise`, the AI rewrites that plan following the coach's
 *           instruction ("đổi squat thành split squat") instead of starting over.
 * Response: { plan: AiPlan, dropped: number, equipmentRelaxed: boolean }
 */

import { requireContentAuthor } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { generateGeminiJson, GeminiError } from '@/lib/gemini'
import {
  buildPrompt,
  filterLibraryByEquipment,
  sanitizeAnswers,
  sanitizePlan,
  PLAN_SCHEMA,
  MIN_LIBRARY_SIZE,
} from '@/lib/aiBlock'
import type { AiLibraryExercise, AiPlan } from '@/lib/aiBlock'
import type { ExerciseType } from '@/types'

// Gemini can queue requests for tens of seconds; give it room to try several keys.
// (Vercel Hobby with Fluid compute allows up to 300 s.)
export const maxDuration = 180

export async function POST(request: Request) {
  try { await requireContentAuthor() } catch {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }

  const body = await request.json().catch(() => ({}))
  const answers = sanitizeAnswers((body as { answers?: unknown }).answers)
  const reviseRaw = (body as { revise?: { plan?: unknown; instruction?: unknown } }).revise
  const instruction = typeof reviseRaw?.instruction === 'string'
    ? reviseRaw.instruction.replace(/\s+/g, ' ').trim().slice(0, 600)
    : ''

  // ── Exercise library (the only exercises the model may use) ────────────────
  const supabase = await createClient()
  const { data: rows, error } = await supabase
    .from('exercises')
    .select('id, name, type, muscle_groups, movement_pattern:movement_patterns(name)')
    .order('name')

  if (error) return Response.json({ error: error.message }, { status: 500 })

  const fullLibrary: AiLibraryExercise[] = (rows ?? []).map(r => {
    // The join comes back as an object or a one-element array depending on how
    // PostgREST infers the relationship.
    const mp = Array.isArray(r.movement_pattern) ? r.movement_pattern[0] : r.movement_pattern
    return {
      id:      r.id as string,
      name:    r.name as string,
      type:    r.type as ExerciseType,
      pattern: (mp as { name?: string } | null | undefined)?.name ?? null,
      muscles: Array.isArray(r.muscle_groups) ? (r.muscle_groups as string[]) : [],
    }
  })

  if (fullLibrary.length < MIN_LIBRARY_SIZE) {
    return Response.json(
      { error: `Kho bài tập mới có ${fullLibrary.length} bài — cần ít nhất ${MIN_LIBRARY_SIZE} bài để AI dựng được khối tập.` },
      { status: 400 },
    )
  }

  const filtered = filterLibraryByEquipment(fullLibrary, answers.equipment)
  const relaxed = filtered.relaxed
  let library = filtered.library

  // ── Revision: re-check the previous plan against the real library ──────────
  let revision: { plan: AiPlan; instruction: string } | undefined
  if (reviseRaw && instruction) {
    const fullById = new Map(fullLibrary.map(e => [e.id, e]))
    const { plan: previous } = sanitizePlan(reviseRaw.plan, entry => {
      const ex = fullById.get(String(entry.exercise_id ?? ''))
      return ex ? { id: ex.id, name: ex.name } : null
    })
    if (!previous) {
      return Response.json({ error: 'Bản khối tập cần sửa không hợp lệ. Hãy tạo lại.' }, { status: 400 })
    }
    // Exercises already in the plan stay addressable even if the equipment
    // filter would exclude them.
    const inLibrary = new Set(library.map(e => e.id))
    const extra = previous.phases.flatMap(p => p.days.flatMap(d => d.exercises))
      .map(e => fullById.get(e.exercise_id))
      .filter((e): e is AiLibraryExercise => !!e && !inLibrary.has(e.id))
    library = [...library, ...[...new Map(extra.map(e => [e.id, e])).values()]]
    revision = { plan: previous, instruction }
  }

  const { system, prompt, refToId } = buildPrompt(answers, library, revision)
  const byId = new Map(library.map(e => [e.id, e]))

  // ── Ask Gemini ─────────────────────────────────────────────────────────────
  let raw: unknown
  try {
    raw = await generateGeminiJson({ system, prompt, schema: PLAN_SCHEMA })
  } catch (err) {
    if (err instanceof GeminiError) {
      return Response.json({ error: err.message }, { status: err.status })
    }
    console.error('[ai/generate] unexpected error:', err)
    return Response.json({ error: 'Không tạo được khối tập bằng AI. Vui lòng thử lại.' }, { status: 500 })
  }

  // ── Validate + resolve exercise codes back to library rows ─────────────────
  const { plan, dropped } = sanitizePlan(raw, entry => {
    const id = refToId.get(String(entry.ref ?? '').trim().toUpperCase())
    const exercise = id ? byId.get(id) : undefined
    return exercise ? { id: exercise.id, name: exercise.name } : null
  })

  if (!plan) {
    return Response.json(
      { error: 'AI trả về khối tập không dùng được (không có buổi tập hợp lệ). Vui lòng thử lại.' },
      { status: 502 },
    )
  }

  if (answers.blockName) plan.name = answers.blockName
  else if (revision) plan.name = revision.plan.name

  return Response.json({ plan, dropped, equipmentRelaxed: relaxed })
}
