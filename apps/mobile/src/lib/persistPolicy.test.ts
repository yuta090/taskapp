import type { PersistedClient } from '@tanstack/react-query-persist-client'
import { describe, expect, it } from 'vitest'
import { markRestoredQueriesStale } from './persistPolicy'

function persisted(keys: string[]): PersistedClient {
  return {
    timestamp: Date.now(),
    buster: '',
    clientState: {
      mutations: [],
      queries: keys.map((k) => ({
        queryKey: [k, 'u1'],
        queryHash: JSON.stringify([k, 'u1']),
        dehydratedAt: Date.now(),
        state: {
          data: [1],
          dataUpdateCount: 1,
          dataUpdatedAt: Date.now(),
          error: null,
          errorUpdateCount: 0,
          errorUpdatedAt: 0,
          fetchFailureCount: 0,
          fetchFailureReason: null,
          fetchMeta: null,
          isInvalidated: false,
          status: 'success',
          fetchStatus: 'idle',
        },
      })),
    },
  } as PersistedClient
}

describe('markRestoredQueriesStale', () => {
  it('端末から戻した問い合わせすべてに「古い」印を付け、データはそのまま残す', () => {
    const out = markRestoredQueriesStale(persisted(['myTasks', 'inbox']))!
    expect(out.clientState.queries.map((q) => q.state.isInvalidated)).toEqual([true, true])
    expect(out.clientState.queries[0].state.data).toEqual([1])
  })

  it('保存が無ければそのまま返す', () => {
    expect(markRestoredQueriesStale(undefined)).toBeUndefined()
  })
})
