import { describe, expect, it } from 'vitest'
import { applyStopReasonText, canConfirmRun, CONFIRM_WINDOW_MS, parseApplyCounts, toApproval } from '@/lib/crm/sf-sync/view'

describe('toApproval（設定の行 → 確定の状態）', () => {
  it('confirmed・paused・unconfirmed をそのまま読み、確定した予行・時刻・間隔を拾う', () => {
    expect(
      toApproval({ state: 'confirmed', approved_run_id: 'r1', approved_at: '2026-12-13T10:00:00+09:00', paused_at: null, sync_interval_minutes: 30 }),
    ).toEqual({ state: 'confirmed', approvedRunId: 'r1', approvedAt: '2026-12-13T10:00:00+09:00', pausedAt: null, intervalMinutes: 30 })
    expect(toApproval({ state: 'paused', paused_at: 'p' })).toMatchObject({ state: 'paused', pausedAt: 'p', approvedRunId: null })
  })
  it('知らない状態・壊れた値は「未確定」・既定の間隔 15 分にする', () => {
    expect(toApproval({ state: 'weird', approved_run_id: 5, sync_interval_minutes: 'x' })).toEqual({
      state: 'unconfirmed',
      approvedRunId: null,
      approvedAt: null,
      pausedAt: null,
      intervalMinutes: 15,
    })
  })
})

describe('canConfirmRun（この予行で確定できるか）', () => {
  const now = Date.parse('2026-12-13T12:00:00+09:00')
  const run = (over: Record<string, unknown> = {}) => ({
    id: 'r2',
    mode: 'dry' as const,
    state: 'done' as const,
    created_at: '2026-12-13T11:00:00+09:00',
    counts: { sfTotal: 1, checked: 1, truncated: false, create: 1, rewrite: 0, csvRewrite: 0, same: 0, deleted: 0, unmappable: 0, ownerUnmapped: 0, unresolvedRefs: 0 },
    ...over,
  })
  const unconfirmed = toApproval({ state: 'unconfirmed' })

  it('終わった予行で、まだ確定していなければ確定できる', () => {
    expect(canConfirmRun(run(), unconfirmed, now)).toBe(true)
  })
  it('同じ予行で確定済みなら出さない', () => {
    expect(canConfirmRun(run({ id: 'r1' }), toApproval({ state: 'confirmed', approved_run_id: 'r1' }), now)).toBe(false)
  })
  it('確定済みでも、新しい予行なら確定し直せる', () => {
    expect(canConfirmRun(run(), toApproval({ state: 'confirmed', approved_run_id: 'r1' }), now)).toBe(true)
  })
  it('止まった予行・動いている予行・結果の読めない予行では確定できない', () => {
    expect(canConfirmRun(run({ state: 'stopped' }), unconfirmed, now)).toBe(false)
    expect(canConfirmRun(run({ state: 'running' }), unconfirmed, now)).toBe(false)
    expect(canConfirmRun(run({ counts: {} }), unconfirmed, now)).toBe(false)
  })
  it('作ってから 24 時間を過ぎた予行では確定できない（DB と同じ）', () => {
    expect(CONFIRM_WINDOW_MS).toBe(24 * 60 * 60 * 1000)
    expect(canConfirmRun(run({ created_at: '2026-12-12T11:59:00+09:00' }), unconfirmed, now)).toBe(false)
    expect(canConfirmRun(run({ created_at: 'x' }), unconfirmed, now)).toBe(false)
  })
  it('止まったあと（paused）は、止まった時刻より後の予行だけ確定できる', () => {
    const paused = toApproval({ state: 'paused', paused_at: '2026-12-13T11:30:00+09:00' })
    expect(canConfirmRun(run(), paused, now)).toBe(false)
    expect(canConfirmRun(run({ created_at: '2026-12-13T11:40:00+09:00' }), paused, now)).toBe(true)
  })
  it('予行が無い・設定が無いときは確定できない', () => {
    expect(canConfirmRun(null, unconfirmed, now)).toBe(false)
    expect(canConfirmRun(run(), null, now)).toBe(false)
  })
})

describe('parseApplyCounts（同期の結果の件数）', () => {
  it('作った・書き換えた・変わらない などの件数を拾う。無い数は 0', () => {
    expect(parseApplyCounts({ created: 2, updated: 3, unchanged: 10, stale: 1, id_conflict: 0, other_org: 0, invalid: 1, pending_refs: 4, unconvertible: 2 })).toEqual({
      created: 2,
      updated: 3,
      unchanged: 10,
      stale: 1,
      idConflict: 0,
      otherOrg: 0,
      invalid: 1,
      pendingRefs: 4,
      unconvertible: 2,
    })
    expect(parseApplyCounts({ created: 1, updated: 0, unchanged: 0 })).toMatchObject({ created: 1, invalid: 0, unconvertible: 0 })
  })
  it('created・updated・unchanged のどれかが数でなければ null', () => {
    expect(parseApplyCounts({ created: '1', updated: 0, unchanged: 0 })).toBeNull()
    expect(parseApplyCounts({ created: -1, updated: 0, unchanged: 0 })).toBeNull()
    expect(parseApplyCounts(null)).toBeNull()
    expect(parseApplyCounts([])).toBeNull()
  })
})

describe('applyStopReasonText（同期が止まった理由の文言）', () => {
  it.each(['safety_valve', 'approval_revoked', 'custom_def_changed', 'too_many_unmappable', 'fingerprint_mismatch', 'not_confirmed', 'needs_reauth', 'connection_changed', 'heartbeat_lost'])(
    '%s は専用の文言（予行ではなく同期の言葉）',
    (reason) => {
      const text = applyStopReasonText(reason)
      expect(text).toContain('同期')
      expect(text).not.toContain('予行が止まりました')
    },
  )
  it('知らない理由・null は一般の文言', () => {
    expect(applyStopReasonText('???')).toBe(applyStopReasonText(null))
    expect(applyStopReasonText(null)).toContain('同期')
  })
})
