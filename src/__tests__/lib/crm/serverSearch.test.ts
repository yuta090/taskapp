import { describe, it, expect } from 'vitest'
import {
  buildCrmSearchFilter,
  isServerSearchQuery,
  matchingAccountIds,
  overlayLocalRows,
  sanitizeSearchTerm,
  searchTermVariants,
  CRM_SEARCH_MAX_ACCOUNT_IDS,
} from '@/lib/crm/serverSearch'

describe('sanitizeSearchTerm', () => {
  it('ふつうの語はそのまま', () => {
    expect(sanitizeSearchTerm('山田商事')).toBe('山田商事')
    expect(sanitizeSearchTerm('abc123')).toBe('abc123')
  })

  it('.or() の区切りや括弧・引用符・バックスラッシュは * に置き換わり、条件を作れない', () => {
    const out = sanitizeSearchTerm('a,b(c)d"e\\f')
    expect(out).toBe('a*b*c*d*e*f')
    expect(out).not.toMatch(/[,()"\\]/)
  })

  it('LIKE のワイルドカード（% _）は * に置き換わる', () => {
    expect(sanitizeSearchTerm('50%_off')).toBe('50*off')
  })

  it('空白は * に、連続する * は 1 つに、前後の * は落ちる', () => {
    expect(sanitizeSearchTerm('  山田   太郎 ')).toBe('山田*太郎')
    expect(sanitizeSearchTerm('**a**')).toBe('a')
  })

  it('改行などの制御文字も条件に入らない', () => {
    expect(sanitizeSearchTerm('a\nb\tc')).toBe('a*b*c')
  })

  it('記号だけなら空になる', () => {
    expect(sanitizeSearchTerm('(),%_')).toBe('')
  })

  it('注入の試み（条件を足そうとする文字列）は、1 つの語の中に閉じ込められる', () => {
    const out = sanitizeSearchTerm('x),owner_id.not.is.null,(y')
    expect(out).not.toMatch(/[,()]/)
  })
})

describe('searchTermVariants', () => {
  it('全角半角・ひらがな・カタカナの言い換えを作る', () => {
    expect(searchTermVariants('ヤマダ')).toEqual(['ヤマダ', 'やまだ'])
    expect(searchTermVariants('やまだ')).toEqual(['やまだ', 'ヤマダ'])
    expect(searchTermVariants('ＡＢＣ')).toEqual(['ＡＢＣ', 'ABC'])
  })

  it('同じ形は 1 つにまとめる', () => {
    expect(searchTermVariants('abc')).toEqual(['abc'])
  })

  it('半角カナは全角に直した形も出す', () => {
    expect(searchTermVariants('ﾔﾏﾀﾞ')).toContain('ヤマダ')
  })

  it('どの形にも * 以外の危険な文字を含まない', () => {
    for (const v of searchTermVariants('a,(b)%_"\\')) expect(v).not.toMatch(/[,()"\\%_]/)
  })
})

describe('isServerSearchQuery', () => {
  it('2 文字以上でサーバー検索の対象', () => {
    expect(isServerSearchQuery('山田')).toBe(true)
    expect(isServerSearchQuery('ab')).toBe(true)
  })

  it('1 文字・空・空白だけは対象にしない', () => {
    expect(isServerSearchQuery('')).toBe(false)
    expect(isServerSearchQuery('山')).toBe(false)
    expect(isServerSearchQuery('   ')).toBe(false)
    expect(isServerSearchQuery(' 山 ')).toBe(false)
  })

  it('条件に使える文字が残らない語は対象にしない', () => {
    expect(isServerSearchQuery('()')).toBe(false)
    expect(isServerSearchQuery('%%')).toBe(false)
  })
})

describe('buildCrmSearchFilter', () => {
  it('取引先は名前・かな・番号・電話に ilike を当てる', () => {
    const f = buildCrmSearchFilter('accounts', '山田')
    expect(f).toBe(
      'name.ilike.*山田*,name_kana.ilike.*山田*,account_number.ilike.*山田*,phone.ilike.*山田*'
    )
  })

  it('責任者は姓・名・かな・メール・電話・携帯に当てる', () => {
    const f = buildCrmSearchFilter('contacts', 'taro')!
    for (const col of ['last_name', 'first_name', 'last_name_kana', 'first_name_kana', 'email', 'phone', 'mobile_phone']) {
      expect(f).toContain(`${col}.ilike.*taro*`)
    }
  })

  it('リードは姓・名・会社名・会社名のかな・メール・電話に当てる', () => {
    const f = buildCrmSearchFilter('leads', 'abc')!
    for (const col of ['last_name', 'first_name', 'company', 'company_kana', 'email', 'phone']) {
      expect(f).toContain(`${col}.ilike.*abc*`)
    }
  })

  it('商談は名前に当て、取引先の id があれば account_id.in で足す', () => {
    const id = '11111111-2222-3333-4444-555555555555'
    expect(buildCrmSearchFilter('opportunities', '更新')).toContain('name.ilike.*更新*')
    expect(buildCrmSearchFilter('opportunities', '更新', { accountIds: [id] })).toContain(`account_id.in.(${id})`)
  })

  it('責任者も、取引先名が当たった取引先の id で探す（手元の検索が取引先名にも当たるのに合わせる）', () => {
    const id = '11111111-2222-3333-4444-555555555555'
    expect(buildCrmSearchFilter('contacts', '山田', { accountIds: [id] })).toContain(`account_id.in.(${id})`)
  })

  it('取引先の id は商談と責任者のときだけ、uuid の形のものだけ入る', () => {
    const id = '11111111-2222-3333-4444-555555555555'
    expect(buildCrmSearchFilter('accounts', '山田', { accountIds: [id] })).not.toContain('account_id')
    expect(buildCrmSearchFilter('leads', '山田', { accountIds: [id] })).not.toContain('account_id')
    const f = buildCrmSearchFilter('opportunities', '更新', { accountIds: [id, 'x),owner_id.is.null,(y'] })!
    expect(f).not.toContain('owner_id')
    expect(f).toContain(`account_id.in.(${id})`)
  })

  it('ひらがな・カタカナの両方で探す', () => {
    const f = buildCrmSearchFilter('accounts', 'やまだ')!
    expect(f).toContain('name_kana.ilike.*やまだ*')
    expect(f).toContain('name_kana.ilike.*ヤマダ*')
  })

  it('電話番号の形の検索語は、数字だけの列にも当てる', () => {
    expect(buildCrmSearchFilter('accounts', '03-1234')).toContain('phone_digits.ilike.*031234*')
    expect(buildCrmSearchFilter('accounts', '山田')).not.toContain('phone_digits')
    expect(buildCrmSearchFilter('opportunities', '12')).not.toContain('phone_digits')
  })

  it('検索語に , ( ) を入れても、条件は増えない', () => {
    const f = buildCrmSearchFilter('accounts', 'a),owner_id.is.null,(b')!
    // 条件の数は 列 4 × 語の形の数。注入した owner_id 条件は無い
    expect(f).not.toContain('owner_id.is')
    const parts = f.split(',')
    expect(parts.every((p) => /^(name|name_kana|account_number|phone)\.ilike\.\*[^,()]+\*$/.test(p))).toBe(true)
  })

  it('対象にならない検索語は null', () => {
    expect(buildCrmSearchFilter('accounts', '山')).toBeNull()
    expect(buildCrmSearchFilter('accounts', '')).toBeNull()
    expect(buildCrmSearchFilter('accounts', '((')).toBeNull()
  })
})

describe('matchingAccountIds', () => {
  const accounts = [
    { id: 'a1', name: '株式会社 山田商事' },
    { id: 'a2', name: '佐藤工業' },
    { id: 'a3', name: 'ヤマダ電機' },
  ]

  it('名前に検索語を含む取引先の id を返す（空白・大文字小文字は無視）', () => {
    expect(matchingAccountIds(accounts, '山田')).toEqual(['a1'])
    expect(matchingAccountIds(accounts, '山田商事')).toEqual(['a1'])
  })

  it('検索語が空なら空', () => {
    expect(matchingAccountIds(accounts, '  ')).toEqual([])
  })

  it('多すぎるときは上限で止める', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ id: `id-${i}`, name: '共通の名前' }))
    expect(matchingAccountIds(many, '共通')).toHaveLength(CRM_SEARCH_MAX_ACCOUNT_IDS)
  })
})

describe('overlayLocalRows', () => {
  it('手元に同じ id の行があれば差し替える（画面での直しが戻らない）', () => {
    const server = [{ id: '1', name: '古い名前' }, { id: '2', name: 'B' }]
    const local = [{ id: '1', name: '直した名前' }]
    expect(overlayLocalRows(server, local)).toEqual([{ id: '1', name: '直した名前' }, { id: '2', name: 'B' }])
  })

  it('手元に無い行はそのまま、順番も変えない', () => {
    const server = [{ id: '9', name: 'X' }, { id: '8', name: 'Y' }]
    expect(overlayLocalRows(server, [{ id: '1', name: 'A' }])).toEqual(server)
  })
})
