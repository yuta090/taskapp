import { describe, expect, it } from 'vitest'
import {
  SAVED_VIEW_KEYS,
  SAVED_VIEW_MAX,
  isSameViewFilters,
  normalizeSavedViewName,
  pickViewFilters,
  savedViewErrorMessage,
  viewQueryPatch,
} from '@/lib/crm/savedViews'

// 一覧が今の表示に使っている値（URL ではなく一覧の状態）から拾う
describe('pickViewFilters', () => {
  it('その種類で残すキーだけを、空でない値だけ拾う', () => {
    expect(pickViewFilters('Account', { owner: 'u1', sort: 'name', view: 'won' })).toEqual({ owner: 'u1', sort: 'name' })
  })

  it('商談は状況と要対応も残す', () => {
    expect(pickViewFilters('Opportunity', { view: 'won_90', attention: 'only' })).toEqual({ view: 'won_90', attention: 'only' })
  })

  it('リードは状況と取引開始済みも、ToDo は状況も、取引先はアーカイブの表示も残す', () => {
    expect(pickViewFilters('Lead', { converted: '1', status: 'working' })).toEqual({ converted: '1', status: 'working' })
    expect(pickViewFilters('Task', { status: 'done', owner: 'all' })).toEqual({ status: 'done', owner: 'all' })
    expect(pickViewFilters('Account', { archived: '1' })).toEqual({ archived: '1' })
  })

  it('空・null・undefined の値は捨てる・何も無ければ空の object', () => {
    expect(pickViewFilters('Contact', { owner: '', sort: null })).toEqual({})
    expect(pickViewFilters('Contact', { owner: undefined })).toEqual({})
  })

  it('既定の値は捨てる（既定のままの一覧は、何も絞っていない見方として扱う）', () => {
    expect(pickViewFilters('Account', { owner: 'all' })).toEqual({})
    expect(pickViewFilters('Task', { owner: 'me', status: 'open' })).toEqual({})
    expect(pickViewFilters('Task', { owner: 'all' })).toEqual({ owner: 'all' })
    expect(pickViewFilters('Opportunity', { view: 'open_all', attention: 'all' })).toEqual({})
    expect(pickViewFilters('Lead', { status: 'all' })).toEqual({})
  })

  it('200 文字を超える値は保存できないので捨てる', () => {
    expect(pickViewFilters('Account', { owner: 'x'.repeat(201) })).toEqual({})
  })

  it('どの種類のキーも DB の形（英小文字と _ で 20 文字まで・10 個まで）に収まる', () => {
    for (const keys of Object.values(SAVED_VIEW_KEYS)) {
      expect(keys.length).toBeLessThanOrEqual(10)
      for (const k of keys) expect(k).toMatch(/^[a-z][a-z_]{0,19}$/)
    }
  })
})

describe('viewQueryPatch', () => {
  it('その種類のキーを全部書き換える（見方に無いキーは消す）', () => {
    expect(viewQueryPatch('Opportunity', { owner: 'u1' })).toEqual({ owner: 'u1', view: null, attention: null, sort: null })
  })

  it('知らないキーは無視する', () => {
    expect(viewQueryPatch('Contact', { owner: 'me', view: 'won', bogus: 'x' })).toEqual({ owner: 'me', sort: null })
  })

  it('文字列でない値は消す扱いにする', () => {
    expect(viewQueryPatch('Contact', { owner: 1 as unknown as string })).toEqual({ owner: null, sort: null })
  })
})

describe('isSameViewFilters', () => {
  it('キーの順番は問わない', () => {
    expect(isSameViewFilters({ owner: 'u1', sort: 'name.asc' }, { sort: 'name.asc', owner: 'u1' })).toBe(true)
  })
  it('値かキーが違えば別', () => {
    expect(isSameViewFilters({ owner: 'u1' }, { owner: 'u2' })).toBe(false)
    expect(isSameViewFilters({ owner: 'u1' }, { owner: 'u1', sort: 'name.asc' })).toBe(false)
    expect(isSameViewFilters({}, {})).toBe(true)
  })
})

describe('normalizeSavedViewName', () => {
  it('前後の空白（全角も）を除く', () => {
    expect(normalizeSavedViewName('　今月の商談 ')).toBe('今月の商談')
  })
  it('空と 41 文字以上は null', () => {
    expect(normalizeSavedViewName('  ')).toBeNull()
    expect(normalizeSavedViewName('あ'.repeat(41))).toBeNull()
    expect(normalizeSavedViewName('あ'.repeat(40))).toBe('あ'.repeat(40))
  })
  it('サロゲートペアの文字は 1 文字に数える（DB の char_length と同じ）', () => {
    expect(normalizeSavedViewName('𠮷'.repeat(40))).toBe('𠮷'.repeat(40))
  })
})

describe('savedViewErrorMessage', () => {
  it('同じ名前・上限・権限を言い分ける', () => {
    expect(savedViewErrorMessage({ code: '23505' })).toBe('同じ名前の見方があります')
    expect(savedViewErrorMessage({ code: '54000' })).toBe(`保存できる見方は ${SAVED_VIEW_MAX} 件までです`)
    expect(savedViewErrorMessage({ code: '42501' })).toBe('見方を保存する権限がありません')
    expect(savedViewErrorMessage(new Error('x'))).toBe('見方を保存できませんでした')
  })
})
