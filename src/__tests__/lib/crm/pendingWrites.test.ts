import { describe, it, expect } from 'vitest'
import { claimWrite, failWrite, succeedWrite } from '@/lib/crm/pendingWrites'

// 項目ごとに、まだ返事の来ていない保存を送った順に覚え、失敗したときに戻す値を決める
let n = 0
const fresh = () => `row-${++n}`

describe('pendingWrites', () => {
  it('1 件だけなら、失敗したら直す前の値に戻す', () => {
    const id = fresh()
    const w = claimWrite('t', id, { owner_id: 'A' })
    expect(failWrite('t', id, w)).toEqual({ owner_id: 'A' })
  })

  it('あとの保存が成功したあとに先の保存が失敗しても、何も戻さない（同じ値でも）', () => {
    const id = fresh()
    const first = claimWrite('t', id, { owner_id: 'A' })
    const second = claimWrite('t', id, { owner_id: 'B' })
    succeedWrite('t', id, second)
    expect(failWrite('t', id, first)).toEqual({})
  })

  it('あとの保存がまだ返事待ちなら、先の保存が失敗しても表示は変えず、あとの保存が失敗したら一番前の値に戻す', () => {
    const id = fresh()
    const first = claimWrite('t', id, { owner_id: 'A' })
    const second = claimWrite('t', id, { owner_id: 'B' })
    expect(failWrite('t', id, first)).toEqual({})
    expect(failWrite('t', id, second)).toEqual({ owner_id: 'A' })
  })

  it('あとの保存が先に失敗したら、先の保存が入れた値に戻し、そのあと先の保存も失敗したら直す前に戻す', () => {
    const id = fresh()
    const first = claimWrite('t', id, { owner_id: 'A' })
    const second = claimWrite('t', id, { owner_id: 'B' })
    expect(failWrite('t', id, second)).toEqual({ owner_id: 'B' })
    expect(failWrite('t', id, first)).toEqual({ owner_id: 'A' })
  })

  it('別の項目の保存は巻き込まない', () => {
    const id = fresh()
    const name = claimWrite('t', id, { name: '元の名前' })
    const owner = claimWrite('t', id, { owner_id: 'A' })
    succeedWrite('t', id, owner)
    expect(failWrite('t', id, name)).toEqual({ name: '元の名前' })
  })
})
