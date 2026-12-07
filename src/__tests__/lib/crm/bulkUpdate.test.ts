import { describe, it, expect } from 'vitest'
import { runBulkUpdate, CrmUpdateSkipped, revertUnchanged } from '@/lib/crm/bulkUpdate'

function deferred() {
  let resolve!: () => void
  let reject!: (e: unknown) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('runBulkUpdate', () => {
  it('全件に更新を呼び、成功した id と失敗した id を分けて返す', async () => {
    const called: string[] = []
    const result = await runBulkUpdate(['a', 'b', 'c'], async (id) => {
      called.push(id)
      if (id === 'b') throw new Error('権限がありません')
    })
    expect(called.sort()).toEqual(['a', 'b', 'c'])
    expect(result.succeeded).toEqual(['a', 'c'])
    expect(result.failed).toEqual([{ id: 'b', message: '権限がありません' }])
  })

  it('Error でない失敗は既定の文言にする', async () => {
    const result = await runBulkUpdate(['a'], async () => {
      throw 'x'
    })
    expect(result.failed).toEqual([{ id: 'a', message: '変更できませんでした' }])
  })

  it('同時に送るのは concurrency 件まで', async () => {
    const gates = new Map<string, ReturnType<typeof deferred>>()
    let running = 0
    let maxRunning = 0
    const ids = ['a', 'b', 'c', 'd', 'e']
    for (const id of ids) gates.set(id, deferred())
    const done = runBulkUpdate(
      ids,
      async (id) => {
        running += 1
        maxRunning = Math.max(maxRunning, running)
        await gates.get(id)!.promise
        running -= 1
      },
      { concurrency: 2 }
    )
    for (const id of ids) {
      await Promise.resolve()
      await Promise.resolve()
      gates.get(id)!.resolve()
    }
    const result = await done
    expect(maxRunning).toBe(2)
    expect(result.succeeded).toEqual(ids)
  })

  it('終わるたびに進み具合を知らせる', async () => {
    const progress: number[] = []
    await runBulkUpdate(['a', 'b', 'c'], async () => {}, { onProgress: (n) => progress.push(n) })
    expect(progress).toEqual([1, 2, 3])
  })

  it('0 件なら何も呼ばない', async () => {
    const result = await runBulkUpdate([], async () => {
      throw new Error('呼ばれない')
    })
    expect(result).toEqual({ succeeded: [], failed: [], skipped: [] })
  })

  it('送る直前に対象から外れた行は送らず、skipped に入れる', async () => {
    const called: string[] = []
    const stillTargeted = new Set(['a', 'c'])
    const result = await runBulkUpdate(
      ['a', 'b', 'c'],
      async (id) => {
        called.push(id)
      },
      { concurrency: 1, shouldRun: (id) => stillTargeted.has(id) }
    )
    expect(called).toEqual(['a', 'c'])
    expect(result).toEqual({ succeeded: ['a', 'c'], failed: [], skipped: ['b'] })
  })

  it('実行中に対象から外した行は、まだ送っていなければ送らない', async () => {
    const first = deferred()
    const called: string[] = []
    const targeted = new Set(['a', 'b'])
    const running = runBulkUpdate(
      ['a', 'b'],
      async (id) => {
        called.push(id)
        if (id === 'a') await first.promise
      },
      { concurrency: 1, shouldRun: (id) => targeted.has(id) }
    )
    targeted.delete('b')
    first.resolve()
    const result = await running
    expect(called).toEqual(['a'])
    expect(result.skipped).toEqual(['b'])
  })
})

describe('runBulkUpdate — 更新関数が送る直前にやめたとき', () => {
  it('CrmUpdateSkipped で断られた行は、失敗でなく「送らなかった」に数える', async () => {
    const result = await runBulkUpdate(['a', 'b'], async (id) => {
      if (id === 'b') throw new CrmUpdateSkipped()
    })
    expect(result).toEqual({ succeeded: ['a'], failed: [], skipped: ['b'] })
  })
})

describe('revertUnchanged', () => {
  it('自分が入れた値のままの項目だけ、直す前に戻す（あとから別の変更が入った項目は残す）', () => {
    const row = { id: 'a', owner_id: 'C', name: '新しい名前', phone: '03' }
    const applied = { owner_id: 'B', name: '新しい名前' }
    const previous = { owner_id: 'A', name: '元の名前' }
    expect(revertUnchanged(row, applied, previous)).toEqual({ id: 'a', owner_id: 'C', name: '元の名前', phone: '03' })
  })
})
