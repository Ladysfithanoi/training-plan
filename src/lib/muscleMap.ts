/**
 * Muscle map data — which body regions an exercise trains, and how hard.
 * Pure functions only.
 *
 * exercises.muscle_groups is free text typed by coaches: seed data uses slugs
 * ("quads", "front_delt"), coaches also write English names ("hamstrings") or
 * Vietnamese ("Mông", "đùi sau"). Everything is normalised (lower case, no
 * diacritics, "_" → " ") and matched against ALIASES. Anything not recognised
 * is dropped rather than guessed.
 *
 * Credit model, same as volumeAdequacy.ts: the first muscle listed is the
 * primary mover (1 set = 1.0), every other one is a synergist (0.5).
 */

export type MuscleRegion =
  | 'chest' | 'front_delt' | 'side_delt' | 'rear_delt' | 'traps'
  | 'biceps' | 'triceps' | 'forearms'
  | 'abs' | 'obliques' | 'lats' | 'lower_back'
  | 'glutes' | 'quads' | 'hamstrings' | 'adductors' | 'calves'

/** Head-to-toe order — also the order of every list built from regions. */
export const REGIONS: MuscleRegion[] = [
  'traps', 'front_delt', 'side_delt', 'rear_delt', 'chest',
  'biceps', 'triceps', 'forearms',
  'lats', 'abs', 'obliques', 'lower_back',
  'glutes', 'quads', 'hamstrings', 'adductors', 'calves',
]

export const REGION_VI: Record<MuscleRegion, string> = {
  traps:      'Cầu vai / lưng giữa',
  front_delt: 'Vai trước',
  side_delt:  'Vai giữa',
  rear_delt:  'Vai sau',
  chest:      'Ngực',
  biceps:     'Tay trước',
  triceps:    'Tay sau',
  forearms:   'Cẳng tay',
  lats:       'Lưng xô',
  abs:        'Bụng',
  obliques:   'Bụng chéo',
  lower_back: 'Lưng dưới',
  glutes:     'Mông',
  quads:      'Đùi trước',
  hamstrings: 'Đùi sau',
  adductors:  'Đùi trong',
  calves:     'Bắp chân',
}

/** Regions small enough that "untrained" is not worth flagging. */
const MINOR: MuscleRegion[] = ['forearms', 'obliques', 'side_delt', 'rear_delt', 'adductors']

/** Every spelling we accept → its region. Keys are already normalised. */
const ALIASES: Record<string, MuscleRegion> = {
  // chest
  chest: 'chest', pecs: 'chest', pectorals: 'chest', 'pectoralis major': 'chest', nguc: 'chest',
  'nguc tren': 'chest', 'nguc duoi': 'chest',
  // shoulders
  'front delt': 'front_delt', 'front delts': 'front_delt', 'anterior delt': 'front_delt', 'vai truoc': 'front_delt',
  shoulders: 'front_delt', shoulder: 'front_delt', delts: 'front_delt', deltoids: 'front_delt', vai: 'front_delt',
  'lateral delt': 'side_delt', 'lateral delts': 'side_delt', 'side delt': 'side_delt', 'side delts': 'side_delt',
  'vai giua': 'side_delt', 'vai ngang': 'side_delt',
  'rear delt': 'rear_delt', 'rear delts': 'rear_delt', 'posterior delt': 'rear_delt', 'vai sau': 'rear_delt',
  'external rotators': 'rear_delt', 'rotator cuff': 'rear_delt', 'co xoay ngoai': 'rear_delt',
  // upper back
  traps: 'traps', trapezius: 'traps', 'mid back': 'traps', 'upper back': 'traps', rhomboids: 'traps',
  'cau vai': 'traps', 'lung giua': 'traps', 'lung tren': 'traps', 'co thang': 'traps',
  lats: 'lats', lat: 'lats', 'latissimus dorsi': 'lats', back: 'lats', 'lung xo': 'lats', 'lung rong': 'lats',
  lung: 'lats',
  // arms
  biceps: 'biceps', brachialis: 'biceps', 'tay truoc': 'biceps', 'nhi dau': 'biceps', 'co tay truoc': 'biceps',
  'co canh tay': 'biceps',
  triceps: 'triceps', 'tay sau': 'triceps', 'tam dau': 'triceps', 'co tay sau': 'triceps',
  forearms: 'forearms', forearm: 'forearms', grip: 'forearms', 'cang tay': 'forearms',
  // core
  abs: 'abs', core: 'abs', abdominals: 'abs', 'rectus abdominis': 'abs', bung: 'abs', 'cot loi': 'abs',
  'co bung': 'abs', 'bung duoi': 'abs',
  obliques: 'obliques', 'bung chech': 'obliques', 'bung cheo': 'obliques', 'eo': 'obliques',
  erectors: 'lower_back', 'lower back': 'lower_back', 'spinal erectors': 'lower_back', 'lung duoi': 'lower_back',
  // legs
  glutes: 'glutes', glute: 'glutes', gluteus: 'glutes', 'glute medius': 'glutes', 'gluteus maximus': 'glutes',
  mong: 'glutes', 'mong giua': 'glutes', 'mong lon': 'glutes',
  quads: 'quads', quadriceps: 'quads', 'dui truoc': 'quads',
  hamstrings: 'hamstrings', hamstring: 'hamstrings', 'dui sau': 'hamstrings',
  adductors: 'adductors', adductor: 'adductors', 'dui trong': 'adductors', 'co khep dui': 'adductors',
  calves: 'calves', calf: 'calves', 'bap chan': 'calves', 'bap chuoi': 'calves',
}

export function normaliseMuscle(raw: string): string {
  return raw
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/đ/gi, 'd')
    .toLowerCase()
    .replace(/[_\-/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function regionOf(raw: string): MuscleRegion | null {
  return ALIASES[normaliseMuscle(raw)] ?? null
}

export type RegionLoad = Partial<Record<MuscleRegion, number>>

/** One exercise done for `sets` working sets. */
export interface MuscleWork {
  muscles: string[]
  sets:    number
}

/** Fractional working sets per region (primary 1.0, synergists 0.5). */
export function computeRegionLoad(work: MuscleWork[]): RegionLoad {
  const load: RegionLoad = {}
  for (const w of work) {
    if (!w.sets) continue
    const seen = new Set<MuscleRegion>()
    w.muscles.forEach((m, i) => {
      const r = regionOf(m)
      if (!r || seen.has(r)) return
      seen.add(r)
      load[r] = (load[r] ?? 0) + w.sets * (i === 0 ? 1 : 0.5)
    })
  }
  return load
}

/** Main regions that got no work at all — "what is being neglected". */
export function untrainedRegions(load: RegionLoad): MuscleRegion[] {
  return REGIONS.filter(r => !MINOR.includes(r) && !(load[r] && load[r]! > 0))
}
