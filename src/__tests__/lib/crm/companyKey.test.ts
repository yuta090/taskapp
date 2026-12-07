import { describe, it, expect } from 'vitest'
import { companyKey, normalizeCompanyName } from '@/lib/crm/companyKey'

describe('normalizeCompanyName', () => {
  it('全角半角・大文字小文字・空白をそろえる', () => {
    expect(normalizeCompanyName('ＡＢＣ　商事')).toBe(normalizeCompanyName('abc商事'))
  })

  it('「株式会社」などの位置（前・後）と略記をそろえる', () => {
    const base = normalizeCompanyName('ソレカラ')
    for (const name of ['株式会社ソレカラ', 'ソレカラ株式会社', '(株)ソレカラ', '（株）ソレカラ', '㈱ソレカラ', 'ソレカラ（株）']) {
      expect(normalizeCompanyName(name)).toBe(base)
    }
  })

  it('有限会社・合同会社・一般社団法人なども外す', () => {
    expect(normalizeCompanyName('有限会社 山田')).toBe('山田')
    expect(normalizeCompanyName('合同会社山田')).toBe('山田')
    expect(normalizeCompanyName('一般社団法人 山田協会')).toBe('山田協会')
    expect(normalizeCompanyName('(有)山田')).toBe('山田')
  })

  it('名前の途中の語は残す（「株式会社」を外したあとが空なら元の語を使う）', () => {
    expect(normalizeCompanyName('株式会社')).toBe('株式会社')
  })
})

describe('companyKey', () => {
  it('法人番号（13 桁）があれば、それで寄せる', () => {
    expect(companyKey({ name: 'A', corporate_number: '1234567890123' })).toEqual({ key: 'cn:1234567890123', by: 'corporate' })
    expect(companyKey({ name: 'B', corporate_number: '１２３４５６７８９０１２３' })).toEqual({
      key: 'cn:1234567890123',
      by: 'corporate',
    })
  })

  it('法人番号が無いか 13 桁でなければ、正規化した名前で寄せる', () => {
    expect(companyKey({ name: '株式会社ソレカラ', corporate_number: null })).toEqual({ key: 'nm:ソレカラ', by: 'name' })
    expect(companyKey({ name: 'ソレカラ（株）', corporate_number: '123' })).toEqual({ key: 'nm:ソレカラ', by: 'name' })
  })

  it('名前も空なら null', () => {
    expect(companyKey({ name: '  ', corporate_number: null })).toBeNull()
  })
})
