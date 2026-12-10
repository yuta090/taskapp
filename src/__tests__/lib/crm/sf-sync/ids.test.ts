import { describe, expect, it } from 'vitest'
import { normalizeSfId } from '@/lib/crm/sf/loginHost'
import { buildMatcher, normalizeObjectSfId } from '@/lib/crm/sf-sync/ids'

const A15 = '001A0000012abcD'
const A18 = normalizeSfId(A15, '001') as string
const B15 = '001A0000012xyzE'
const B18 = normalizeSfId(B15, '001') as string
const C15 = '003A0000012abcD'
const C18 = normalizeSfId(C15, '003') as string

describe('normalizeObjectSfId', () => {
  it('15 桁は 18 桁にそろえ、18 桁はそのまま返す', () => {
    expect(A18).toHaveLength(18)
    expect(normalizeObjectSfId('Account', A15)).toBe(A18)
    expect(normalizeObjectSfId('Account', A18)).toBe(A18)
  })

  it('接頭辞が合わない（取引先に 003）・ID の形でない値は null', () => {
    expect(normalizeObjectSfId('Account', C15)).toBeNull()
    expect(normalizeObjectSfId('Contact', A18)).toBeNull()
    expect(normalizeObjectSfId('Account', 'acme-001')).toBeNull()
    expect(normalizeObjectSfId('Account', '')).toBeNull()
    expect(normalizeObjectSfId('Account', null)).toBeNull()
    expect(normalizeObjectSfId('Account', 123)).toBeNull()
  })

  it('18 桁の末尾 3 文字が合わない値（大文字小文字が壊れた値）は null', () => {
    expect(normalizeObjectSfId('Account', A15 + 'AAA' === A18 ? A15 + 'AAB' : A15 + 'AAA')).toBeNull()
  })

  it('大文字小文字を区別する（15 桁の大文字小文字が違えば別の ID）', () => {
    const lower = normalizeObjectSfId('Account', A15.toLowerCase())
    expect(lower).not.toBe(A18)
  })
})

describe('buildMatcher', () => {
  const linked = new Set<string>()

  it('18 桁どうしで一致する', () => {
    const match = buildMatcher('Account', [{ localId: 'l1', sfId: A18 }], linked)
    expect(match(A18)).toEqual({ kind: 'matched', localId: 'l1', csv: true })
    expect(match(B18)).toEqual({ kind: 'none' })
  })

  it('TaskApp が 15 桁のとき、SF の 18 桁と先頭 15 桁で一致する', () => {
    const match = buildMatcher('Account', [{ localId: 'l1', sfId: A15 }], linked)
    expect(match(A18)).toEqual({ kind: 'matched', localId: 'l1', csv: true })
  })

  it('15 桁と 18 桁の 2 行が同じ SF の行に当たるときは結ばず ambiguous', () => {
    const match = buildMatcher(
      'Account',
      [
        { localId: 'l1', sfId: A15 },
        { localId: 'l2', sfId: A18 },
      ],
      linked,
    )
    expect(match(A18)).toEqual({ kind: 'ambiguous', localIds: ['l1', 'l2'] })
    expect(match(B18)).toEqual({ kind: 'none' })
  })

  it('同じ 18 桁が 2 行あっても ambiguous', () => {
    const match = buildMatcher(
      'Account',
      [
        { localId: 'l1', sfId: A18 },
        { localId: 'l2', sfId: A18 },
      ],
      linked,
    )
    expect(match(A18).kind).toBe('ambiguous')
  })

  it('15 桁の大文字小文字が違う行は結ばない', () => {
    const match = buildMatcher('Account', [{ localId: 'l1', sfId: A15.toLowerCase() }], linked)
    expect(match(A18)).toEqual({ kind: 'none' })
  })

  it('ID の形でない値・接頭辞が合わない値・空の値は照合に使わない', () => {
    const match = buildMatcher(
      'Account',
      [
        { localId: 'l1', sfId: 'not-an-id' },
        { localId: 'l2', sfId: C18 },
        { localId: 'l3', sfId: null },
        { localId: 'l4', sfId: '' },
      ],
      linked,
    )
    expect(match(A18)).toEqual({ kind: 'none' })
    expect(match(B18)).toEqual({ kind: 'none' })
  })

  it('links のある行は csv: false、ない行（CSV で入れた行）は csv: true', () => {
    const match = buildMatcher(
      'Account',
      [
        { localId: 'l1', sfId: A18 },
        { localId: 'l2', sfId: B18 },
      ],
      new Set(['l2']),
    )
    expect(match(A18)).toEqual({ kind: 'matched', localId: 'l1', csv: true })
    expect(match(B18)).toEqual({ kind: 'matched', localId: 'l2', csv: false })
  })

  it('SF 側の ID が壊れていれば invalid', () => {
    const match = buildMatcher('Account', [{ localId: 'l1', sfId: A18 }], linked)
    expect(match('xyz')).toEqual({ kind: 'invalid' })
    expect(match(C18)).toEqual({ kind: 'invalid' })
  })
})
