/**
 * "AI rà soát giáo án" — prompt, answer schema and validation.
 * ─────────────────────────────────────────────────────────────────────────────
 * Pure functions only (no I/O).
 *
 * The AI reads the athlete's current meso (base rows) and recent log, then
 * either says nothing needs to change or proposes a short list of DISCRETE
 * changes from a closed list of types. Every change names the evidence.
 *
 * The model never sees database ids: plan rows are P1, P2 …, sessions days are
 * D1, D2 …, library exercises are E1, E2 …. validateReview() maps them back and
 * drops anything that does not resolve or is out of range — the validator, not
 * the prompt, is what keeps bad changes out.
 */

// ─── Input shapes (built by the route from the database) ─────────────────────

export interface ReviewPlanRow {
  id:            string        // phase_exercises.id
  exercise_id:   string
  name:          string
  day_id:        string | null
  sets:          number
  rep_min:       number
  rep_max:       number
  rir:           number | null
  muscles:       string[]
}

export interface ReviewDay { id: string; label: string }

export interface ReviewLoggedSet {
  exercise_id: string
  set_number:  number
  reps:        number | null
  kg:          number | null
  rir:         number | null
}

export interface ReviewSession {
  date:        string
  status:      string
  performance: string | null   // exceed | meet | miss
  rirFeel:     string | null   // easier | on_target | too_hard
  recovery:    string | null   // great | normal | sore
  sets:        ReviewLoggedSet[]
}

export interface ReviewLibraryExercise {
  id:      string
  name:    string
  type:    string
  pattern: string | null
  muscles: string[]
}

export interface ReviewContext {
  phaseName:      string
  phaseType:      string
  weekInPhase:    number | null
  durationWeeks:  number
  frequency:      number
  days:           ReviewDay[]
  plan:           ReviewPlanRow[]
  sessions:       ReviewSession[]
  library:        ReviewLibraryExercise[]
  /** Short descriptions of changes the coach declined in earlier reviews. */
  declined:       string[]
  /** Optional question / instruction typed by the coach. */
  coachNote:      string
}

// ─── Proposal (validated, stored, shown to the coach) ────────────────────────

export type ReviewChangeType = 'sets' | 'reps' | 'rir' | 'swap' | 'remove' | 'add'

export interface ReviewChange {
  id:    string                  // c1, c2 …
  type:  ReviewChangeType
  /** phase_exercises.id for every type except "add". */
  phase_exercise_id: string | null
  /** Exercise the change is about (current one, or the one added / swapped in). */
  exercise_id:   string
  exercise_name: string
  /** For "swap": the exercise being replaced. */
  from_name:     string | null
  /** For "add": the day it goes into. */
  day_id:        string | null
  day_label:     string | null
  before:        { sets?: number; rep_min?: number; rep_max?: number; rir?: number | null } | null
  after:         { sets?: number; rep_min?: number; rep_max?: number; rir?: number | null }
  why:           string
}

export interface ReviewProposal {
  nochange: boolean
  summary:  string
  changes:  ReviewChange[]
  notes:    string[]
  evidence: { from: string | null; to: string | null; sessions: number }
}

// ─── Prompt ───────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are an evidence-based strength coach (Eric Helms' Muscle & Strength Pyramid, RP volume landmarks) reviewing a client's CURRENT mesocycle against what they actually logged. A personal trainer will read your answer and decide which changes to apply.

Decide whether the plan should change. Change something only when the log says so:
- An exercise whose working sets keep landing at RIR 0 (or the client reports "too hard" / "miss") for several sessions, or whose load and reps have not moved for 3+ sessions → too ambitious or no longer fitting: lower the reps, raise the RIR, cut a set, or swap it for a similar exercise.
- An exercise that is consistently easy (RIR well above target, reps above the range) → raise the challenge (more reps, lower RIR, or one more set).
- Recovery reported as "sore" repeatedly → reduce volume (cut sets) rather than adding work.
- A main muscle group with clearly too little weekly work while others get plenty → add an exercise or a set.
- Planned sessions repeatedly skipped, body weight or lifestyle issues → write a NOTE; do not change the plan for that.

Change nothing when nothing warrants it. A plan that works needs no interference; inventing changes to look useful destroys the coach's trust. Then set "nochange": true and explain briefly in "summary".

Rules:
- Use only the codes given: plan rows P1, P2 …, days D1, D2 …, library exercises E1, E2 …. Never invent a code.
- At most 6 changes, few and high-conviction. One change per plan row.
- Allowed types: "sets" (new set count 1–8), "reps" (new rep_min / rep_max), "rir" (new RIR 0–5), "swap" (replace the row's exercise with a library exercise of similar movement), "remove" (delete the row), "add" (add a library exercise to a day, with sets / rep_min / rep_max / rir).
- Do not re-propose a change listed under "Declined earlier" unless the new evidence is clearly stronger.
- "why": 1–2 Vietnamese sentences naming the concrete evidence (dates, RIR values, reps, how many sessions). Refer to exercises and days by their NAMES, never by codes.
- Write "summary" and "notes" in Vietnamese. If pain or injury appears, program conservatively and suggest seeing a professional; never diagnose.`

const PERF_EN: Record<string, string> = { exceed: 'exceeded', meet: 'met', miss: 'missed' }
const FEEL_EN: Record<string, string> = { easier: 'easier than target', on_target: 'on target', too_hard: 'too hard' }
const REC_EN:  Record<string, string> = { great: 'great', normal: 'normal', sore: 'sore joints' }

/** Build the prompt and the code → id maps used by validateReview(). */
export function buildReviewPrompt(ctx: ReviewContext): {
  system: string
  prompt: string
  maps: { rows: Map<string, ReviewPlanRow>; days: Map<string, ReviewDay>; lib: Map<string, ReviewLibraryExercise> }
} {
  const rows = new Map<string, ReviewPlanRow>()
  const days = new Map<string, ReviewDay>()
  const lib  = new Map<string, ReviewLibraryExercise>()
  const rowCodeByExercise = new Map<string, string>()

  ctx.days.forEach((d, i) => days.set(`D${i + 1}`, d))
  const dayCode = (id: string | null) =>
    [...days.entries()].find(([, d]) => d.id === id)?.[0] ?? '-'

  ctx.plan.forEach((r, i) => {
    const code = `P${i + 1}`
    rows.set(code, r)
    rowCodeByExercise.set(r.exercise_id, code)
  })
  ctx.library.forEach((e, i) => lib.set(`E${i + 1}`, e))

  const nameOf = new Map(ctx.library.map(e => [e.id, e.name]))
  for (const r of ctx.plan) nameOf.set(r.exercise_id, r.name)

  const planLines = [...rows.entries()].map(([code, r]) =>
    `${code} | ${dayCode(r.day_id)} | ${r.name} | ${r.sets} sets × ${r.rep_min}-${r.rep_max} reps | RIR ${r.rir ?? '-'} | ${r.muscles.join(', ') || '-'}`)

  const sessionLines = ctx.sessions.map(s => {
    const byEx = new Map<string, ReviewLoggedSet[]>()
    for (const set of s.sets) {
      const list = byEx.get(set.exercise_id) ?? []
      list.push(set)
      byEx.set(set.exercise_id, list)
    }
    const survey = [
      s.performance ? `performance ${PERF_EN[s.performance] ?? s.performance}` : null,
      s.rirFeel ? `effort ${FEEL_EN[s.rirFeel] ?? s.rirFeel}` : null,
      s.recovery ? `recovery ${REC_EN[s.recovery] ?? s.recovery}` : null,
    ].filter(Boolean).join(', ')
    const exLines = [...byEx.entries()].map(([exId, sets]) => {
      const label = rowCodeByExercise.get(exId) ?? nameOf.get(exId) ?? 'other exercise'
      const txt = sets
        .sort((a, b) => a.set_number - b.set_number)
        .map(x => `${x.kg ?? '-'}kg×${x.reps ?? '-'}${x.rir != null ? `@RIR${x.rir}` : ''}`)
        .join(', ')
      return `   ${label}: ${txt}`
    })
    return [`${s.date} (${s.status}${survey ? `; ${survey}` : ''})`, ...exLines].join('\n')
  })

  const libLines = [...lib.entries()].map(([code, e]) =>
    `${code} | ${e.name} | ${e.type} | ${e.pattern ?? '-'} | ${e.muscles.join(', ') || '-'}`)

  const prompt = [
    'CURRENT MESOCYCLE',
    `${ctx.phaseName} (${ctx.phaseType}), ${ctx.durationWeeks} weeks, ${ctx.frequency} sessions/week` +
      (ctx.weekInPhase ? `, client is in week ${ctx.weekInPhase}` : ''),
    'Days: ' + ([...days.entries()].map(([c, d]) => `${c} = ${d.label}`).join('; ') || 'no split configured'),
    '',
    'PLAN ROWS (code | day | exercise | prescription | RIR target | muscles)',
    planLines.join('\n') || '(empty)',
    '',
    `TRAINING LOG — last ${ctx.sessions.length} sessions, newest first (kg×reps@RIR per working set)`,
    sessionLines.join('\n') || '(nothing logged)',
    '',
    'DECLINED EARLIER (the coach did not apply these)',
    ctx.declined.length > 0 ? ctx.declined.map(d => `- ${d}`).join('\n') : '(none)',
    '',
    ctx.coachNote ? `COACH'S QUESTION / FOCUS: ${ctx.coachNote}\n` : '',
    'EXERCISE LIBRARY for swaps and additions (code | name | type | pattern | muscles)',
    libLines.join('\n'),
    '',
    'Review the mesocycle now.',
  ].join('\n')

  return { system: SYSTEM_PROMPT, prompt, maps: { rows, days, lib } }
}

/** JSON Schema of the answer (no array bounds — Gemini rejects nested ones). */
export const REVIEW_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    nochange: { type: 'boolean' },
    summary:  { type: 'string', description: '2-4 Vietnamese sentences: how the block is going and what you propose.' },
    changes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          type:    { type: 'string', enum: ['sets', 'reps', 'rir', 'swap', 'remove', 'add'] },
          row:     { type: 'string', description: 'Plan row code (P…) — every type except add.' },
          day:     { type: 'string', description: 'Day code (D…) — add only.' },
          ref:     { type: 'string', description: 'Library code (E…) — swap and add.' },
          sets:    { type: 'integer' },
          rep_min: { type: 'integer' },
          rep_max: { type: 'integer' },
          rir:     { type: 'integer' },
          why:     { type: 'string' },
        },
        required: ['type', 'why'],
      },
    },
    notes: { type: 'array', items: { type: 'string' } },
  },
  required: ['nochange', 'summary', 'changes', 'notes'],
}

// ─── Validation ───────────────────────────────────────────────────────────────

const MAX_CHANGES = 6

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}
function intIn(v: unknown, min: number, max: number): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  if (!Number.isFinite(n)) return null
  const r = Math.round(n)
  return r >= min && r <= max ? r : null
}
const txt = (v: unknown, max: number) =>
  typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : ''

/**
 * Turn the model's answer into a ReviewProposal. Unknown codes, out-of-range
 * numbers, duplicate targets and no-op changes are dropped (counted in
 * `dropped`).
 */
export function validateReview(
  raw: unknown,
  maps: ReturnType<typeof buildReviewPrompt>['maps'],
  evidence: ReviewProposal['evidence'],
): { proposal: ReviewProposal; dropped: number } {
  const root = rec(raw)
  const rawChanges = Array.isArray(root.changes) ? root.changes : []

  // The model sometimes quotes codes ("Back Squat (P1)", "buổi D1") in its prose:
  // drop a code that follows its own name, replace any other code by the name.
  const nameOfCode = new Map<string, string>()
  for (const [code, r] of maps.rows) nameOfCode.set(code, r.name)
  for (const [code, d] of maps.days) nameOfCode.set(code, d.label)
  for (const [code, e] of maps.lib) nameOfCode.set(code, e.name)
  const clean = (s: string) => s
    .replace(/\s*\(([PDE]\d{1,3})\)/g, '')
    .replace(/\b([PDE]\d{1,3})\b/g, (m, code: string) => nameOfCode.get(code) ?? m)
    .replace(/\s{2,}/g, ' ')
    .trim()
  const changes: ReviewChange[] = []
  const usedRows = new Set<string>()
  let dropped = 0

  for (const item of rawChanges) {
    if (changes.length >= MAX_CHANGES) { dropped++; continue }
    const c = rec(item)
    const type = c.type as ReviewChangeType
    const why = clean(txt(c.why, 400))
    const id = `c${changes.length + 1}`

    if (type === 'add') {
      const day = maps.days.get(txt(c.day, 10).toUpperCase())
      const ex  = maps.lib.get(txt(c.ref, 10).toUpperCase())
      const sets = intIn(c.sets, 1, 8) ?? 3
      let repMin = intIn(c.rep_min, 1, 50) ?? 8
      let repMax = intIn(c.rep_max, 1, 50) ?? 12
      if (repMin > repMax) [repMin, repMax] = [repMax, repMin]
      const rir = intIn(c.rir, 0, 5) ?? 2
      if ((!day && maps.days.size > 0) || !ex) { dropped++; continue }
      changes.push({
        id, type, phase_exercise_id: null,
        exercise_id: ex.id, exercise_name: ex.name, from_name: null,
        day_id: day?.id ?? null, day_label: day?.label ?? null,
        before: null, after: { sets, rep_min: repMin, rep_max: repMax, rir }, why,
      })
      continue
    }

    const rowCode = txt(c.row, 10).toUpperCase()
    const row = maps.rows.get(rowCode)
    if (!row || usedRows.has(rowCode)) { dropped++; continue }

    const base = {
      id, type, phase_exercise_id: row.id,
      exercise_id: row.exercise_id, exercise_name: row.name, from_name: null,
      day_id: row.day_id, day_label: null,
      before: { sets: row.sets, rep_min: row.rep_min, rep_max: row.rep_max, rir: row.rir },
      why,
    }

    if (type === 'sets') {
      const sets = intIn(c.sets, 1, 8)
      if (sets === null || sets === row.sets) { dropped++; continue }
      changes.push({ ...base, before: { sets: row.sets }, after: { sets } })
    } else if (type === 'reps') {
      let repMin = intIn(c.rep_min, 1, 50)
      let repMax = intIn(c.rep_max, 1, 50)
      if (repMin === null || repMax === null) { dropped++; continue }
      if (repMin > repMax) [repMin, repMax] = [repMax, repMin]
      if (repMin === row.rep_min && repMax === row.rep_max) { dropped++; continue }
      changes.push({ ...base, before: { rep_min: row.rep_min, rep_max: row.rep_max }, after: { rep_min: repMin, rep_max: repMax } })
    } else if (type === 'rir') {
      const rir = intIn(c.rir, 0, 5)
      if (rir === null || rir === row.rir) { dropped++; continue }
      changes.push({ ...base, before: { rir: row.rir }, after: { rir } })
    } else if (type === 'swap') {
      const ex = maps.lib.get(txt(c.ref, 10).toUpperCase())
      if (!ex || ex.id === row.exercise_id) { dropped++; continue }
      const after: ReviewChange['after'] = {}
      const sets = intIn(c.sets, 1, 8)
      let repMin = intIn(c.rep_min, 1, 50)
      let repMax = intIn(c.rep_max, 1, 50)
      if (sets !== null) after.sets = sets
      if (repMin !== null && repMax !== null) {
        if (repMin > repMax) [repMin, repMax] = [repMax, repMin]
        after.rep_min = repMin
        after.rep_max = repMax
      }
      changes.push({ ...base, exercise_id: ex.id, exercise_name: ex.name, from_name: row.name, after })
    } else if (type === 'remove') {
      changes.push({ ...base, after: {} })
    } else {
      dropped++
      continue
    }
    usedRows.add(rowCode)
  }

  const notes = (Array.isArray(root.notes) ? root.notes : [])
    .map(n => clean(txt(n, 400))).filter(Boolean).slice(0, 5)

  return {
    proposal: {
      nochange: changes.length === 0,
      summary:  clean(txt(root.summary, 1200)) || (changes.length === 0
        ? 'AI không thấy lý do cần thay đổi giáo án ở thời điểm này.'
        : 'AI đề xuất một số điều chỉnh cho giai đoạn hiện tại.'),
      changes,
      notes,
      evidence,
    },
    dropped,
  }
}

/** One-line Vietnamese description of a change (UI + "declined" memory). */
export function describeChange(c: ReviewChange): string {
  const b = c.before ?? {}
  const a = c.after
  switch (c.type) {
    case 'sets':   return `${c.exercise_name}: ${b.sets} → ${a.sets} hiệp`
    case 'reps':   return `${c.exercise_name}: ${b.rep_min}–${b.rep_max} → ${a.rep_min}–${a.rep_max} reps`
    case 'rir':    return `${c.exercise_name}: RIR ${b.rir ?? '—'} → ${a.rir}`
    case 'swap':   return `Đổi ${c.from_name} → ${c.exercise_name}`
    case 'remove': return `Bỏ ${c.exercise_name}`
    case 'add':    return `Thêm ${c.exercise_name}${c.day_label ? ` vào ${c.day_label}` : ''} (${a.sets} × ${a.rep_min}–${a.rep_max}, RIR ${a.rir})`
  }
}

/** Changes the coach did not apply — remembered for the next review. */
export function declinedDescriptions(changes: ReviewChange[], applied: string[]): string[] {
  return changes.filter(c => !applied.includes(c.id)).map(describeChange)
}
