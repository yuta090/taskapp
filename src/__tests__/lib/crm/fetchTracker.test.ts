import { describe, it, expect } from 'vitest'
import { QueryClient, onlineManager } from '@tanstack/react-query'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { getFetchTracker } from '@/lib/crm/fetchTracker'

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
const hashOf = (qc: QueryClient, key: readonly unknown[]) => qc.getQueryCache().find({ queryKey: key, exact: true })!.queryHash

describe('fetchTracker', () => {
  it('追跡するのは権限（mine）とプロジェクト情報（crossSpaces）のキーだけ。それ以外のキーは記録しない', async () => {
    const qc = newClient()
    const tracker = getFetchTracker(qc)
    await qc.fetchQuery({ queryKey: ['crm', 'accounts', 's1'], queryFn: async () => [1] })
    await qc.fetchQuery({ queryKey: ['other'], queryFn: async () => 1 })
    expect(tracker.seq()).toBe(0)
    expect(tracker.settled(hashOf(qc, ['crm', 'accounts', 's1']))).toBeUndefined()
    expect(tracker.startedAfter(hashOf(qc, ['other']), 0)).toBe(false)

    await qc.fetchQuery({ queryKey: crmQueryKeys.accessMine('o1'), queryFn: async () => [1] })
    await qc.fetchQuery({ queryKey: crmQueryKeys.crossSpaces('o1', ['s1']), queryFn: async () => [2] })
    expect(tracker.settled(hashOf(qc, crmQueryKeys.accessMine('o1')))?.ok).toBe(true)
    expect(tracker.settled(hashOf(qc, crmQueryKeys.crossSpaces('o1', ['s1'])))?.ok).toBe(true)
    expect(tracker.seq()).toBe(2)
  })

  it('キャッシュを消す（clear）と、開始番号も結果も残らない', async () => {
    const qc = newClient()
    const tracker = getFetchTracker(qc)
    const key = crmQueryKeys.accessMine('o1')
    await qc.fetchQuery({ queryKey: key, queryFn: async () => [1] })
    const hash = hashOf(qc, key)
    expect(tracker.startedAfter(hash, 0)).toBe(true)
    expect(tracker.settled(hash)).toBeDefined()

    qc.clear()
    expect(tracker.startedAfter(hash, 0)).toBe(false)
    expect(tracker.settled(hash)).toBeUndefined()
  })

  it('番号は queryFn が実際に実行された時点で振る。オフラインで止まっている（paused）間は番号なしで、再接続で動き出したときに振る（codex 18 回目）', async () => {
    const qc = newClient()
    qc.mount() // 再接続で止まっている取得を再開する購読
    const tracker = getFetchTracker(qc)
    const key = crmQueryKeys.accessMine('o1')
    let calls = 0
    onlineManager.setOnline(false)
    let promise: Promise<unknown>
    try {
      promise = qc.fetchQuery({ queryKey: key, queryFn: async () => (calls++, [1]) })
      await Promise.resolve()
      expect(qc.getQueryCache().find({ queryKey: key, exact: true })!.state.fetchStatus).toBe('paused')
      expect(tracker.seq()).toBe(0)
      expect(tracker.startedAfter(hashOf(qc, key), 0)).toBe(false)
      expect(calls).toBe(0)
    } finally {
      onlineManager.setOnline(true)
    }
    await promise
    qc.unmount()
    expect(calls).toBe(1)
    expect(tracker.seq()).toBe(1)
    expect(tracker.startedAfter(hashOf(qc, key), 0)).toBe(true)
    expect(tracker.settled(hashOf(qc, key))).toMatchObject({ start: 1, ok: true })
  })
})
