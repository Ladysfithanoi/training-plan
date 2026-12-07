/**
 * Server-side loader for the activity heatmap (12 months) and the muscle map
 * (last 12 weeks) of one person. Used by the athlete's own progress page and by
 * the coach's athlete-detail page.
 *
 * Dates are Vietnam calendar dates (src/lib/date.ts).
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysISO, todayISO } from '@/lib/date'
import type { ActivityDay } from '@/components/stats/ActivityHeatmap'
import type { BodyMapEntry } from '@/components/stats/BodyMap'

const PAGE = 1000          // PostgREST's default max rows per request
const ID_CHUNK = 150       // session ids per `in (...)` filter

type SetRow = {
  session_id:  string
  exercise_id: string
  exercise:    { muscle_groups: string[] | null } | { muscle_groups: string[] | null }[] | null
}

export async function loadActivityData(
  supabase: SupabaseClient,
  userId: string,
): Promise<{ heatmapDays: ActivityDay[]; bodyMapEntries: BodyMapEntry[] }> {
  const today = todayISO()
  const yearAgo = addDaysISO(today, -371)
  const bodyFrom = addDaysISO(today, -84)

  const { data: sessions, error } = await supabase
    .from('workout_sessions')
    .select('id, session_date')
    .eq('user_id', userId)
    .eq('status', 'completed')
    .gte('session_date', yearAgo)
    .order('session_date', { ascending: false })
    .limit(500)

  if (error || !sessions || sessions.length === 0) return { heatmapDays: [], bodyMapEntries: [] }

  const dateOf = new Map(sessions.map(s => [s.id as string, s.session_date as string]))
  const ids = [...dateOf.keys()]

  // Fetch every working set of those sessions, in id chunks and row pages.
  const rows: SetRow[] = []
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const chunk = ids.slice(i, i + ID_CHUNK)
    for (let from = 0; ; from += PAGE) {
      const { data, error: setErr } = await supabase
        .from('workout_sets')
        .select('session_id, exercise_id, exercise:exercises(muscle_groups)')
        .in('session_id', chunk)
        .eq('is_warmup', false)
        .range(from, from + PAGE - 1)
      if (setErr || !data) break
      rows.push(...(data as SetRow[]))
      if (data.length < PAGE) break
    }
  }

  // Heatmap: working sets per day (a completed session with no sets still counts as 0).
  const perDay = new Map<string, number>()
  for (const d of dateOf.values()) perDay.set(d, perDay.get(d) ?? 0)
  // Body map: sets per (session, exercise).
  const perSessionExercise = new Map<string, { date: string; muscles: string[]; sets: number }>()

  for (const r of rows) {
    const date = dateOf.get(r.session_id)
    if (!date) continue
    perDay.set(date, (perDay.get(date) ?? 0) + 1)
    if (date < bodyFrom) continue
    const ex = Array.isArray(r.exercise) ? r.exercise[0] : r.exercise
    const key = `${r.session_id}:${r.exercise_id}`
    const cur = perSessionExercise.get(key)
    if (cur) cur.sets++
    else perSessionExercise.set(key, { date, muscles: ex?.muscle_groups ?? [], sets: 1 })
  }

  return {
    heatmapDays: [...perDay.entries()].map(([date, sets]) => ({ date, sets })),
    bodyMapEntries: [...perSessionExercise.values()],
  }
}
