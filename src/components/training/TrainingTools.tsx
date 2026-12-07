'use client'

/**
 * Tools shown while a workout is being logged:
 *   • keeps the screen on (Screen Wake Lock) — can be switched off;
 *   • a rest timer that starts by itself each time a new set is logged, and can
 *     also be started by hand. It beeps and vibrates when the rest is over.
 *
 * Both preferences (screen on, rest length) are remembered per device.
 */

import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { useWakeLock, wakeLockSupported } from '@/lib/wakeLock'

const REST_PRESETS = [60, 90, 120, 180]
const KEY_REST   = 'tp.restSeconds'
const KEY_AWAKE  = 'tp.keepAwake'
const KEY_AUTO   = 'tp.autoRest'

function readPref<T>(key: string, fallback: T, parse: (s: string) => T | null): T {
  try {
    const raw = window.localStorage.getItem(key)
    if (raw === null) return fallback
    return parse(raw) ?? fallback
  } catch {
    return fallback
  }
}
function writePref(key: string, value: string) {
  try { window.localStorage.setItem(key, value) } catch { /* private mode — fine */ }
}

/** Wall clock, read only from event handlers / effects (never during render). */
const clock = () => Date.now()

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`

/** Short double beep through Web Audio — no sound file needed. */
function beep() {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctx) return
    const ctx = new Ctx()
    for (const at of [0, 0.25]) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.frequency.value = 880
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + at)
      gain.gain.exponentialRampToValueAtTime(0.3, ctx.currentTime + at + 0.02)
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.18)
      osc.connect(gain).connect(ctx.destination)
      osc.start(ctx.currentTime + at)
      osc.stop(ctx.currentTime + at + 0.2)
    }
    setTimeout(() => void ctx.close().catch(() => {}), 800)
  } catch { /* audio blocked — vibration still fires */ }
}

interface Props {
  /** False while the workout is read-only (finished / past week): tools hidden. */
  active: boolean
  /**
   * Ids of every set already saved in the scope on screen. A new id appearing
   * means a set was just logged → the rest timer starts.
   */
  loggedSetIds: string[]
  /** Changes when the coach switches week / day — resets the baseline. */
  scopeKey: string
}

export function TrainingTools({ active, loggedSetIds, scopeKey }: Props) {
  const [hydrated, setHydrated]   = useState(false)
  const [keepAwake, setKeepAwake] = useState(true)
  const [autoRest, setAutoRest]   = useState(true)
  const [restSec, setRestSec]     = useState(90)
  /** Epoch ms when the current rest ends; null = no rest running. */
  const [endsAt, setEndsAt]       = useState<number | null>(null)
  const [now, setNow]             = useState(0)
  const [open, setOpen]           = useState(false)

  // Read the saved preferences once, after mount (localStorage is client-only,
  // so it cannot be read during the server render).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setKeepAwake(readPref(KEY_AWAKE, true, s => s === '1'))
    setAutoRest(readPref(KEY_AUTO, true, s => s === '1'))
    setRestSec(readPref(KEY_REST, 90, s => (REST_PRESETS.includes(Number(s)) ? Number(s) : null)))
    setHydrated(true)
  }, [])

  useWakeLock(active && hydrated && keepAwake)

  // ── Start the rest timer when a NEW set id shows up ─────────────────────────
  const seen = useRef<{ scope: string; ids: Set<string> } | null>(null)
  const idsKey = loggedSetIds.join(',')
  useEffect(() => {
    const ids = new Set(loggedSetIds)
    const prev = seen.current
    seen.current = { scope: scopeKey, ids }
    // First render or a different week/day: just take the baseline.
    if (!prev || prev.scope !== scopeKey) return
    const isNew = loggedSetIds.some(id => !prev.ids.has(id))
    if (isNew && active && autoRest) {
      setEndsAt(clock() + restSec * 1000)
      setNow(clock())
    }
    // idsKey stands in for loggedSetIds (stable string vs new array each render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, scopeKey])

  // ── Tick while a rest is running; beep + vibrate at the end ─────────────────
  useEffect(() => {
    if (endsAt === null) return
    const id = setInterval(() => {
      const t = clock()
      setNow(t)
      if (t >= endsAt) {
        clearInterval(id)
        setEndsAt(null)
        beep()
        try { navigator.vibrate?.([200, 100, 200]) } catch { /* not supported */ }
      }
    }, 250)
    return () => clearInterval(id)
  }, [endsAt])

  if (!active) return null

  const remaining = endsAt === null ? 0 : Math.max(0, Math.ceil((endsAt - now) / 1000))
  const running = endsAt !== null

  function start(sec: number) {
    setEndsAt(clock() + sec * 1000)
    setNow(clock())
  }
  function choosePreset(sec: number) {
    setRestSec(sec)
    writePref(KEY_REST, String(sec))
    if (running) start(sec)
  }

  return (
    <div className="fixed bottom-4 right-4 z-[55] flex flex-col items-end gap-2 print:hidden">
      {open && (
        <div className="w-64 rounded-2xl border border-ink/10 bg-paper p-4 shadow-xl space-y-3">
          <div>
            <p className="text-[10px] font-semibold uppercase tracking-widest text-ink/45 mb-1.5">Thời gian nghỉ</p>
            <div className="grid grid-cols-4 gap-1">
              {REST_PRESETS.map(s => (
                <button
                  key={s}
                  type="button"
                  onClick={() => choosePreset(s)}
                  className={cn(
                    'rounded-lg border py-1.5 text-xs font-semibold tabular-nums transition-colors',
                    restSec === s ? 'border-amber bg-amber/10 text-amber' : 'border-ink/15 text-ink/60 hover:border-ink/30',
                  )}
                >
                  {fmt(s)}
                </button>
              ))}
            </div>
          </div>

          <label className="flex items-center justify-between gap-2 text-xs text-ink/70">
            Tự bấm giờ khi ghi xong một hiệp
            <input
              type="checkbox"
              checked={autoRest}
              onChange={e => { setAutoRest(e.target.checked); writePref(KEY_AUTO, e.target.checked ? '1' : '0') }}
              className="h-4 w-4 accent-amber"
            />
          </label>

          <label className="flex items-center justify-between gap-2 text-xs text-ink/70">
            <span>
              Giữ màn hình luôn sáng
              {!wakeLockSupported() && <span className="block text-[10px] text-ink/35">Trình duyệt này chưa hỗ trợ</span>}
            </span>
            <input
              type="checkbox"
              checked={keepAwake}
              disabled={!wakeLockSupported()}
              onChange={e => { setKeepAwake(e.target.checked); writePref(KEY_AWAKE, e.target.checked ? '1' : '0') }}
              className="h-4 w-4 accent-amber"
            />
          </label>

          <div className="flex gap-1.5 pt-1">
            {running ? (
              <>
                <button type="button" onClick={() => setEndsAt(e => (e ?? clock()) + 15_000)}
                  className="flex-1 rounded-lg border border-ink/15 py-1.5 text-xs font-semibold text-ink/70 hover:border-ink/30">
                  +15 giây
                </button>
                <button type="button" onClick={() => setEndsAt(null)}
                  className="flex-1 rounded-lg border border-danger/30 py-1.5 text-xs font-semibold text-danger hover:bg-danger/5">
                  Bỏ qua
                </button>
              </>
            ) : (
              <button type="button" onClick={() => start(restSec)}
                className="flex-1 rounded-lg bg-ink py-1.5 text-xs font-semibold text-paper hover:bg-ink/85">
                Bắt đầu nghỉ {fmt(restSec)}
              </button>
            )}
          </div>
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-label="Đồng hồ nghỉ giữa hiệp"
        className={cn(
          'flex items-center gap-2 rounded-full border px-4 py-2.5 text-sm font-semibold shadow-lg transition-colors',
          running ? 'border-amber bg-amber text-paper' : 'border-ink/15 bg-paper text-ink/70 hover:text-ink',
        )}
      >
        <svg className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <circle cx="12" cy="13" r="8" strokeWidth={2} />
          <path strokeLinecap="round" strokeWidth={2} d="M12 9v4l2.5 2M9 2h6" />
        </svg>
        <span className="tabular-nums">{running ? fmt(remaining) : 'Nghỉ'}</span>
      </button>
    </div>
  )
}
