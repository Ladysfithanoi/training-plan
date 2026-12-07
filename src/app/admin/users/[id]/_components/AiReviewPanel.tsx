'use client'

/**
 * "AI rà soát giáo án" tab of the athlete page.
 * The AI reads the current meso + last 12 weeks of log and proposes discrete
 * changes; the coach ticks the ones to apply. An applied review can be undone.
 */

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/Button'
import { cn, formatDate } from '@/lib/utils'
import { describeChange } from '@/lib/aiReview'
import type { ReviewChange, ReviewProposal } from '@/lib/aiReview'

type Review = {
  id:          string
  status:      'proposed' | 'applied' | 'reverted' | 'dismissed'
  proposal:    ReviewProposal & { dropped?: number; split?: { blockId: string; name: string } }
  applied:     string[]
  created_at:  string
  applied_at:  string | null
  reverted_at: string | null
  phase_id:    string | null
}

type Info = {
  reviews:          Review[]
  hasProgram:       boolean
  currentPhaseId?:  string | null
  canEdit?:         boolean
  canSplit?:        boolean
  sharedWith?:      number
  hasWeekOverrides?: boolean
  setupError?:      string
}

const TYPE_BADGE: Record<ReviewChange['type'], { label: string; cls: string }> = {
  sets:   { label: 'Số hiệp',  cls: 'bg-amber/10 text-amber border-amber/30' },
  reps:   { label: 'Reps',     cls: 'bg-amber/10 text-amber border-amber/30' },
  rir:    { label: 'RIR',      cls: 'bg-amber/10 text-amber border-amber/30' },
  swap:   { label: 'Đổi bài',  cls: 'bg-sky-500/10 text-sky-700 border-sky-400/30' },
  remove: { label: 'Bỏ bài',   cls: 'bg-danger/10 text-danger border-danger/30' },
  add:    { label: 'Thêm bài', cls: 'bg-herb/10 text-herb border-herb/30' },
}

const STATUS_VI: Record<Review['status'], string> = {
  proposed:  'Đang chờ duyệt',
  applied:   'Đã áp dụng',
  reverted:  'Đã hoàn tác',
  dismissed: 'Đã đóng',
}

export function AiReviewPanel({ athleteId }: { athleteId: string }) {
  const router = useRouter()
  const [info, setInfo]       = useState<Info | null>(null)
  const [loadErr, setLoadErr] = useState<string | null>(null)
  const [note, setNote]       = useState('')
  const [running, setRunning] = useState(false)
  const [busy, setBusy]       = useState<string | null>(null)
  const [error, setError]     = useState<string | null>(null)
  const [picked, setPicked]   = useState<Record<string, Set<string>>>({})
  /** Per open review: split the shared block, or change it for everyone. */
  const [mode, setMode]       = useState<Record<string, 'split' | 'shared'>>({})

  async function load() {
    try {
      const res = await fetch(`/api/athletes/${athleteId}/ai-review`)
      const data = await res.json()
      if (!res.ok) { setLoadErr(data.error ?? `Lỗi máy chủ (${res.status})`); return }
      setInfo(data as Info)
      // Pre-tick every change of open proposals.
      const next: Record<string, Set<string>> = {}
      for (const r of (data as Info).reviews) {
        if (r.status === 'proposed') next[r.id] = new Set((r.proposal.changes ?? []).map(c => c.id))
      }
      setPicked(next)
    } catch {
      setLoadErr('Không thể kết nối đến máy chủ.')
    }
  }

  // Fetch on mount / athlete change; load() only sets state after the request returns.
  // eslint-disable-next-line react-hooks/set-state-in-effect, react-hooks/exhaustive-deps
  useEffect(() => { void load() }, [athleteId])

  async function runReview() {
    setRunning(true)
    setError(null)
    try {
      const res = await fetch(`/api/athletes/${athleteId}/ai-review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ note }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { setError(data.error ?? `Lỗi máy chủ (${res.status})`); return }
      setNote('')
      await load()
    } catch {
      setError('Không thể kết nối đến máy chủ. Vui lòng thử lại.')
    } finally {
      setRunning(false)
    }
  }

  async function act(review: Review, action: 'apply' | 'revert' | 'dismiss', applyMode: 'split' | 'shared' = 'split') {
    setBusy(review.id)
    setError(null)
    try {
      const res = await fetch(`/api/ai-reviews/${review.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, changeIds: [...(picked[review.id] ?? [])], mode: applyMode }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) { setError(data.error ?? `Lỗi máy chủ (${res.status})`); return }
      if (data.split?.name) {
        // The athlete moved to a new block — refresh the server-rendered page too.
        router.refresh()
      }
      if (Array.isArray(data.failed) && data.failed.length > 0) {
        setError(`${data.failed.length} thay đổi không áp dụng được (bài tập có thể đã bị sửa hoặc xoá).`)
      }
      await load()
    } catch {
      setError('Không thể kết nối đến máy chủ. Vui lòng thử lại.')
    } finally {
      setBusy(null)
    }
  }

  function toggle(reviewId: string, changeId: string) {
    setPicked(prev => {
      const set = new Set(prev[reviewId] ?? [])
      if (set.has(changeId)) set.delete(changeId); else set.add(changeId)
      return { ...prev, [reviewId]: set }
    })
  }

  if (loadErr) return <p className="text-sm text-danger">{loadErr}</p>
  if (!info) {
    return (
      <div className="flex justify-center py-10">
        <div className="h-6 w-6 animate-spin rounded-full border-2 border-ink/15 border-t-ink" />
      </div>
    )
  }

  const latestOpen = info.reviews.find(r => r.status === 'proposed')

  return (
    <div className="space-y-5">
      {/* ── Intro + run ─────────────────────────────────────────────────── */}
      <div className="rounded-2xl border border-ink/10 bg-white p-5 space-y-3">
        <div>
          <p className="text-sm font-semibold text-ink">AI rà soát giáo án</p>
          <p className="text-xs text-ink/55 mt-1 leading-relaxed">
            AI đọc giai đoạn hiện tại cùng nhật ký 12 tuần gần nhất (tạ, reps, RIR, đánh giá sau buổi)
            rồi đề xuất từng thay đổi cụ thể kèm lý do. Không có gì thay đổi cho tới khi bạn bấm áp dụng,
            và bản đã áp dụng có thể hoàn tác.
          </p>
        </div>

        {info.setupError ? (
          <p className="rounded-lg border border-amber/30 bg-amber/5 px-3 py-2 text-xs text-ink/70">{info.setupError}</p>
        ) : !info.hasProgram ? (
          <p className="text-xs text-ink/45">Học viên chưa được giao khối tập nào đang chạy.</p>
        ) : (
          <>
            <textarea
              value={note}
              onChange={e => setNote(e.target.value)}
              rows={2}
              maxLength={400}
              placeholder="(Không bắt buộc) Điều bạn muốn AI chú ý, vd: học viên than đau vai tuần này; muốn tăng mông…"
              className="w-full rounded-lg border border-ink/15 bg-white px-3 py-2 text-sm text-ink focus:border-amber focus:ring-1 focus:ring-amber outline-none resize-y placeholder:text-ink/30"
            />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" onClick={() => void runReview()} loading={running} disabled={running || !!latestOpen}>
                ✨ Rà soát bằng AI
              </Button>
              {latestOpen && (
                <span className="text-xs text-ink/45">Hãy xử lý bản đề xuất đang chờ bên dưới trước khi rà soát lần mới.</span>
              )}
              {running && <span className="text-xs text-ink/45">AI đang đọc nhật ký tập… thường mất dưới một phút.</span>}
            </div>
          </>
        )}

        {(info.sharedWith ?? 0) > 1 && (
          <p className="text-[11px] text-amber">
            ⚠ Khối tập này đang giao cho {info.sharedWith} học viên. Khi áp dụng, bạn chọn tách khối riêng cho học viên này hay sửa cho cả nhóm.
          </p>
        )}
        {info.hasWeekOverrides && (
          <p className="text-[11px] text-ink/50">
            Giai đoạn này có tuần được tùy chỉnh riêng. Thay đổi chỉ áp dụng vào bộ Gốc; các tuần đã có bản riêng giữ nguyên.
          </p>
        )}
        {error && <p className="rounded-lg bg-danger/8 border border-danger/20 px-3 py-2 text-sm text-danger">{error}</p>}
      </div>

      {/* ── Reviews ─────────────────────────────────────────────────────── */}
      {info.reviews.length === 0 && !info.setupError && info.hasProgram && (
        <p className="text-center text-xs text-ink/40 py-4">Chưa có lần rà soát nào.</p>
      )}

      {info.reviews.map(r => {
        const p = r.proposal
        const changes = p.changes ?? []
        const isOpen = r.status === 'proposed'
        const stale = isOpen && info.currentPhaseId && r.phase_id !== info.currentPhaseId
        const sel = picked[r.id] ?? new Set<string>()
        return (
          <div key={r.id} className={cn('rounded-2xl border bg-white overflow-hidden', isOpen ? 'border-amber/40' : 'border-ink/10')}>
            <div className="px-5 py-3 border-b border-ink/8 flex flex-wrap items-center gap-2">
              <p className="text-xs font-semibold text-ink">{formatDate(r.created_at)}</p>
              <span className={cn(
                'rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide',
                r.status === 'applied' ? 'border-herb/30 bg-herb/10 text-herb'
                  : r.status === 'proposed' ? 'border-amber/30 bg-amber/10 text-amber'
                  : 'border-ink/15 bg-ink/5 text-ink/45',
              )}>
                {p.nochange && r.status === 'dismissed' ? 'Không cần đổi' : STATUS_VI[r.status]}
              </span>
              {p.evidence?.sessions ? (
                <span className="ml-auto text-[11px] text-ink/40">
                  Đọc {p.evidence.sessions} buổi
                  {p.evidence.from && p.evidence.to ? ` · ${formatDate(p.evidence.from)} – ${formatDate(p.evidence.to)}` : ''}
                </span>
              ) : null}
            </div>

            <div className="px-5 py-4 space-y-4">
              <p className="text-sm text-ink/80 leading-relaxed">{p.summary}</p>

              {changes.length > 0 && (
                <ul className="space-y-2">
                  {changes.map(c => {
                    const wasApplied = r.applied?.includes(c.id)
                    return (
                      <li key={c.id} className={cn(
                        'rounded-xl border px-3 py-2.5',
                        isOpen && sel.has(c.id) ? 'border-amber/40 bg-amber/[0.04]' : 'border-ink/10',
                        !isOpen && !wasApplied && 'opacity-55',
                      )}>
                        <label className={cn('flex items-start gap-3', isOpen && 'cursor-pointer')}>
                          {isOpen ? (
                            <input
                              type="checkbox"
                              checked={sel.has(c.id)}
                              onChange={() => toggle(r.id, c.id)}
                              className="mt-0.5 h-4 w-4 shrink-0 accent-amber"
                            />
                          ) : (
                            <span className="mt-0.5 w-4 shrink-0 text-center text-xs">{wasApplied ? '✓' : '–'}</span>
                          )}
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className={cn('rounded-full border px-1.5 py-0.5 text-[9px] font-bold uppercase', TYPE_BADGE[c.type].cls)}>
                                {TYPE_BADGE[c.type].label}
                              </span>
                              <span className="text-sm font-medium text-ink">{describeChange(c)}</span>
                            </div>
                            {c.why && <p className="text-xs text-ink/55 leading-snug">{c.why}</p>}
                          </div>
                        </label>
                      </li>
                    )
                  })}
                </ul>
              )}

              {p.notes?.length > 0 && (
                <div className="rounded-lg bg-ink/[0.03] border border-ink/8 px-3 py-2.5">
                  <p className="text-[10px] font-semibold uppercase tracking-widest text-ink/40 mb-1">Ghi chú (không đổi giáo án)</p>
                  <ul className="list-disc pl-4 space-y-1 text-xs text-ink/65">
                    {p.notes.map((n, i) => <li key={i}>{n}</li>)}
                  </ul>
                </div>
              )}

              {stale && (
                <p className="text-[11px] text-amber">Học viên đã sang giai đoạn khác — đề xuất này không còn áp dụng được.</p>
              )}

              {isOpen && (() => {
                const shared = (info.sharedWith ?? 0) > 1
                // Not the block's author → the only way is a private copy.
                const mustSplit = !info.canEdit
                const canApply = info.canEdit || info.canSplit
                const effectiveMode: 'split' | 'shared' = mustSplit ? 'split' : (mode[r.id] ?? 'split')
                const willSplit = mustSplit || (shared && effectiveMode === 'split')
                return (
                  <div className="space-y-3">
                    {canApply && shared && info.canEdit && (
                      <fieldset className="rounded-xl border border-ink/10 px-3 py-2.5 space-y-2">
                        <legend className="px-1 text-[11px] font-semibold text-ink/60">
                          Khối tập đang giao cho {info.sharedWith} học viên
                        </legend>
                        <label className="flex items-start gap-2 text-xs text-ink/75 cursor-pointer">
                          <input
                            type="radio"
                            name={`mode-${r.id}`}
                            checked={effectiveMode === 'split'}
                            onChange={() => setMode(prev => ({ ...prev, [r.id]: 'split' }))}
                            className="mt-0.5 accent-amber"
                          />
                          <span>
                            <span className="font-semibold text-ink">Tách khối riêng cho học viên này rồi áp dụng</span>
                            <span className="block text-[11px] text-ink/50">
                              Học viên được chuyển sang một bản sao của khối (giữ nguyên giai đoạn, tuần và lịch sử đã ghi).
                              Những học viên khác giữ nguyên khối cũ.
                            </span>
                          </span>
                        </label>
                        <label className="flex items-start gap-2 text-xs text-ink/75 cursor-pointer">
                          <input
                            type="radio"
                            name={`mode-${r.id}`}
                            checked={effectiveMode === 'shared'}
                            onChange={() => setMode(prev => ({ ...prev, [r.id]: 'shared' }))}
                            className="mt-0.5 accent-amber"
                          />
                          <span>
                            <span className="font-semibold text-ink">Áp dụng cho cả {info.sharedWith} học viên</span>
                            <span className="block text-[11px] text-ink/50">Sửa thẳng vào khối tập dùng chung.</span>
                          </span>
                        </label>
                      </fieldset>
                    )}
                    {canApply && mustSplit && (
                      <p className="text-[11px] text-ink/55">
                        Bạn không phải người tạo khối tập này, nên học viên sẽ được chuyển sang một bản sao riêng
                        do bạn quản lý rồi mới áp dụng thay đổi. Khối gốc giữ nguyên.
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      {canApply ? (
                        <Button
                          type="button"
                          size="sm"
                          loading={busy === r.id}
                          disabled={busy !== null || sel.size === 0 || !!stale}
                          onClick={() => void act(r, 'apply', effectiveMode)}
                        >
                          {willSplit ? `Tách khối riêng & áp dụng ${sel.size} thay đổi` : `Áp dụng ${sel.size} thay đổi`}
                        </Button>
                      ) : (
                        <span className="text-[11px] text-ink/45 self-center">
                          Tài khoản trải nghiệm chỉ xem được đề xuất, không áp dụng được.
                        </span>
                      )}
                      <Button type="button" size="sm" variant="secondary" disabled={busy !== null} onClick={() => void act(r, 'dismiss')}>
                        Bỏ qua đề xuất
                      </Button>
                    </div>
                  </div>
                )
              })()}

              {r.status === 'applied' && p.split && (
                <p className="text-[11px] text-ink/55">
                  Học viên đã được chuyển sang khối riêng <span className="font-semibold text-ink">“{p.split.name}”</span>.
                  Hoàn tác chỉ trả lại các thay đổi bài tập; học viên vẫn ở khối riêng này.
                </p>
              )}

              {r.status === 'applied' && info.canEdit && (
                <Button type="button" size="sm" variant="secondary" loading={busy === r.id} disabled={busy !== null} onClick={() => void act(r, 'revert')}>
                  Hoàn tác
                </Button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
