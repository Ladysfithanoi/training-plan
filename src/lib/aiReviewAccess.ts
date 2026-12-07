/**
 * Access checks shared by the "AI rà soát giáo án" routes. SERVER ONLY.
 *
 * Reading / generating a review: admin, the coach who created the athlete, or
 * the person themself (staff also log their own training).
 * Applying / reverting: additionally needs edit rights on the block — admin or
 * the block's author — because the change lands in the shared block.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Profile } from '@/types'

export async function canCoachAthlete(db: SupabaseClient, caller: Profile, athleteId: string): Promise<boolean> {
  if (caller.role === 'admin' || caller.id === athleteId) return true
  const { data } = await db.from('profiles').select('created_by').eq('id', athleteId).maybeSingle()
  return !!data && data.created_by === caller.id
}

export async function canEditBlock(db: SupabaseClient, caller: Profile, blockId: string | null): Promise<boolean> {
  if (!blockId) return false
  if (caller.role === 'admin') return true
  const { data } = await db.from('training_blocks').select('created_by').eq('id', blockId).maybeSingle()
  return !!data && data.created_by === caller.id
}

/** True when an error says the ai_plan_reviews table does not exist yet. */
export function isMissingTable(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false
  return err.code === '42P01' || err.code === 'PGRST205' || /ai_plan_reviews/.test(err.message ?? '')
}

export const MISSING_TABLE_MESSAGE =
  'Chưa có bảng ai_plan_reviews. Hãy chạy migration 016_add_ai_plan_reviews.sql trong Supabase SQL editor.'
