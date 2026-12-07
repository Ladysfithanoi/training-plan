'use client'

/**
 * Screen Wake Lock — keeps the phone's screen on while a workout is being
 * logged, so nobody has to unlock it between sets.
 *
 * The browser drops the lock by itself whenever the page stops being visible
 * (tab switch, app in background, screen locked by hand). So we keep our own
 * "wanted" flag and take the lock again every time the page becomes visible.
 * Browsers without the API (older iOS) simply do nothing.
 */

import { useEffect } from 'react'

type Sentinel = { release: () => Promise<void>; addEventListener: (t: 'release', f: () => void) => void }
type WakeLockApi = { request: (type: 'screen') => Promise<Sentinel> }

const api = (): WakeLockApi | null =>
  typeof navigator !== 'undefined' && 'wakeLock' in navigator
    ? (navigator as unknown as { wakeLock: WakeLockApi }).wakeLock
    : null

export const wakeLockSupported = () => api() !== null

let sentinel: Sentinel | null = null
let wanted = false
let pending = false

async function acquire() {
  const wl = api()
  if (!wl || !wanted || sentinel || pending || document.visibilityState !== 'visible') return
  pending = true
  try {
    const s = await wl.request('screen')
    if (!wanted) { void s.release().catch(() => {}); return }
    sentinel = s
    s.addEventListener('release', () => { if (sentinel === s) sentinel = null })
  } catch {
    // Refused (low-power mode, low battery…). Nothing the user can act on —
    // try again next time the page becomes visible.
    sentinel = null
  } finally {
    pending = false
  }
}

function onVisibility() {
  if (document.visibilityState === 'visible') void acquire()
}

function requestWakeLock() {
  if (wanted) return
  wanted = true
  document.addEventListener('visibilitychange', onVisibility)
  void acquire()
}

function releaseWakeLock() {
  wanted = false
  document.removeEventListener('visibilitychange', onVisibility)
  const s = sentinel
  sentinel = null
  if (s) void s.release().catch(() => {})
}

/** Hold the screen on for as long as `enabled` stays true. */
export function useWakeLock(enabled: boolean) {
  useEffect(() => {
    if (!enabled) return
    requestWakeLock()
    return releaseWakeLock
  }, [enabled])
}
