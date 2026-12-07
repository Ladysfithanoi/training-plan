/**
 * Deep-copy a training block — SERVER ONLY (service-role client).
 * ─────────────────────────────────────────────────────────────────────────────
 * Copies phases → phase_exercises → workout_days → day_exercises into a new
 * block owned by `ownerId`, regenerating every primary key and every
 * split_days day-key so the copy is fully independent of the source (no shared
 * rows, no UNIQUE(day_key) collision).
 *
 * Used by "Tạo mới → sao chép từ khối có sẵn" and by "AI rà soát → tách khối
 * riêng cho học viên này". Returns the id maps so callers can follow rows from
 * the source block into the copy.
 *
 * The caller must already have checked that the user may create blocks.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

export interface CopyBlockResult {
  blockId:    string
  /** old phase id → new phase id */
  phaseIdMap: Map<string, string>
  /** old split_days day key → new day key */
  dayKeyMap:  Map<string, string>
  /** old phase_exercise id → new id */
  peIdMap:    Map<string, string>
}

export class CopyBlockError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export async function copyBlock(
  db: SupabaseClient,
  sourceId: string,
  newName: string,
  description: string | null,
  ownerId: string,
): Promise<CopyBlockResult> {
  // ── Source block ───────────────────────────────────────────────────────────
  const { data: src, error: srcErr } = await db
    .from('training_blocks')
    .select('*')
    .eq('id', sourceId)
    .single()

  if (srcErr || !src) throw new CopyBlockError('Khối tập nguồn không tồn tại.', 404)

  // ── New block ────────────────────────────────────────────────────────────
  const { data: block, error: blockErr } = await db
    .from('training_blocks')
    .insert({
      name:             newName,
      description:      description ?? src.description ?? null,
      total_mesocycles: src.total_mesocycles ?? 3,
      created_by:       ownerId,
    })
    .select()
    .single()

  if (blockErr || !block) throw new CopyBlockError(blockErr?.message ?? 'Không thể tạo khối tập.')

  // ── Phases (regenerate ids + split_days day-keys) ──────────────────────────
  const { data: srcPhases } = await db
    .from('phases')
    .select('*')
    .eq('block_id', sourceId)

  const phaseIdMap = new Map<string, string>()
  const dayKeyMap  = new Map<string, string>()

  if (srcPhases && srcPhases.length > 0) {
    const phaseRows = srcPhases.map(p => {
      const newPhaseId = crypto.randomUUID()
      phaseIdMap.set(p.id, newPhaseId)

      const { id: _id, created_at: _ca, block_id: _bid, split_days, ...rest } = p
      void _id; void _ca; void _bid
      const newSplitDays = Array.isArray(split_days)
        ? split_days.map((d: { id: string }) => {
            const newKey = crypto.randomUUID()
            dayKeyMap.set(d.id, newKey)
            return { ...d, id: newKey }
          })
        : (split_days ?? [])

      return { ...rest, id: newPhaseId, block_id: block.id, split_days: newSplitDays }
    })

    const { error: phaseErr } = await db.from('phases').insert(phaseRows)
    if (phaseErr) {
      // Roll back the orphan block so a failed copy doesn't leave an empty shell.
      await db.from('training_blocks').delete().eq('id', block.id)
      throw new CopyBlockError(`Không thể sao chép giai đoạn: ${phaseErr.message}`)
    }
  }

  // ── Phase exercises (remap phase_id + day_id) ──────────────────────────────
  const peIdMap = new Map<string, string>()

  if (phaseIdMap.size > 0) {
    const { data: srcPEs } = await db
      .from('phase_exercises')
      .select('*')
      .in('phase_id', [...phaseIdMap.keys()])

    if (srcPEs && srcPEs.length > 0) {
      const peRows = srcPEs.map(pe => {
        const newId = crypto.randomUUID()
        peIdMap.set(pe.id, newId)
        const { id: _id, created_at: _ca, phase_id, day_id, ...rest } = pe
        void _id; void _ca
        return {
          ...rest,
          id:       newId,
          phase_id: phaseIdMap.get(phase_id),
          day_id:   day_id != null ? (dayKeyMap.get(day_id) ?? null) : null,
        }
      })

      const { error: peErr } = await db.from('phase_exercises').insert(peRows)
      if (peErr) {
        await db.from('training_blocks').delete().eq('id', block.id)
        throw new CopyBlockError(`Không thể sao chép bài tập: ${peErr.message}`)
      }
    }
  }

  // ── workout_days + day_exercises (relational mirror — best-effort) ─────────
  // These tables were created by hand in Supabase and may drift / lack columns.
  // The reload source of truth is phase_exercises.day_id (already copied above),
  // so a failure here must not fail the whole copy.
  try {
    if (phaseIdMap.size > 0) {
      const { data: srcDays } = await db
        .from('workout_days')
        .select('*')
        .in('phase_id', [...phaseIdMap.keys()])

      if (srcDays && srcDays.length > 0) {
        const dayIdMap = new Map<string, string>()
        const dayRows = srcDays.map(wd => {
          const newId = crypto.randomUUID()
          dayIdMap.set(wd.id, newId)
          const { id: _id, created_at: _ca, phase_id, program_id: _pid, day_key, ...rest } = wd
          void _id; void _ca; void _pid
          return {
            ...rest,
            id:         newId,
            phase_id:   phaseIdMap.get(phase_id),
            program_id: block.id,
            day_key:    dayKeyMap.get(day_key) ?? crypto.randomUUID(),
          }
        })

        const { error: daysErr } = await db.from('workout_days').insert(dayRows)
        if (daysErr) {
          console.error('copyBlock workout_days insert error:', daysErr)
        } else {
          const { data: srcDE } = await db
            .from('day_exercises')
            .select('*')
            .in('workout_day_id', srcDays.map(d => d.id))

          if (srcDE && srcDE.length > 0) {
            const deRows = srcDE
              .map(de => {
                const { id: _id, created_at: _ca, workout_day_id, phase_exercise_id, ...rest } = de
                void _id; void _ca
                return {
                  ...rest,
                  workout_day_id:    dayIdMap.get(workout_day_id),
                  phase_exercise_id: peIdMap.get(phase_exercise_id),
                }
              })
              .filter(r => r.workout_day_id && r.phase_exercise_id)

            if (deRows.length > 0) {
              const { error: deErr } = await db.from('day_exercises').insert(deRows)
              if (deErr) console.error('copyBlock day_exercises insert error:', deErr)
            }
          }
        }
      }
    }
  } catch (err) {
    console.error('copyBlock relational-mirror copy failed (non-fatal):', err)
  }

  return { blockId: block.id as string, phaseIdMap, dayKeyMap, peIdMap }
}
