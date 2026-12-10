import { describe, expect, it } from 'vitest'
import { autoMapUsers } from '@/lib/crm/sf-sync/userMap'
import { normalizeSfId } from '@/lib/crm/sf/loginHost'

const sf = (n: number, email: string | null) => ({ id: `005${String(n).padStart(12, '0')}`, email })

describe('autoMapUsers', () => {
  it('メールが（大文字小文字を除いて）同じ 1 人どうしを結ぶ。鍵は 18 桁の SF ユーザー ID', () => {
    const out = autoMapUsers([sf(1, 'Taro@Example.com'), sf(2, 'hanako@example.com')], [
      { userId: 'u1', email: 'taro@example.com' },
      { userId: 'u2', email: 'other@example.com' },
    ])
    expect(out.map.get(normalizeSfId(sf(1, '').id, '005') as string)).toBe('u1')
    expect(out.matched).toBe(1)
    expect(out.unmatchedSf).toBe(1)
    expect(out.unmatchedMembers).toBe(1)
  })

  it('同じメールが SF 側・TaskApp 側のどちらかに 2 人以上いたら結ばない', () => {
    const dupSf = autoMapUsers([sf(1, 'a@x.com'), sf(2, 'a@x.com')], [{ userId: 'u1', email: 'a@x.com' }])
    expect(dupSf.matched).toBe(0)
    expect(dupSf.ambiguous).toBe(1)
    const dupMember = autoMapUsers([sf(1, 'a@x.com')], [{ userId: 'u1', email: 'a@x.com' }, { userId: 'u2', email: 'A@x.com' }])
    expect(dupMember.matched).toBe(0)
    expect(dupMember.ambiguous).toBe(1)
  })

  it('メールが空・ID が壊れた行は使わない', () => {
    const out = autoMapUsers([sf(1, null), { id: 'bad', email: 'a@x.com' }, sf(3, '  ')], [{ userId: 'u1', email: 'a@x.com' }, { userId: 'u2', email: null }])
    expect(out.matched).toBe(0)
  })

  it('結果にメールを含めない（数と対応表だけ）', () => {
    const out = autoMapUsers([sf(1, 'secret@example.com')], [{ userId: 'u1', email: 'secret@example.com' }])
    expect(JSON.stringify([...out.map.entries(), out.matched, out.unmatchedSf, out.unmatchedMembers, out.ambiguous])).not.toContain('secret')
  })
})
