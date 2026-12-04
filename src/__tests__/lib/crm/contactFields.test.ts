import { describe, expect, it } from 'vitest'
import { buildContactName, buildContactPhoneDigits, nullIfBlank } from '@/lib/crm/contactFields'

// DB の生成列（name・phone_digits）と同じ形を、楽観的な行のために手元で作る

describe('buildContactName', () => {
  it('姓と名を半角空白でつなぐ', () => {
    expect(buildContactName('田中', '太郎')).toBe('田中 太郎')
  })
  it('名が無ければ姓だけ（DB の last_name || coalesce(\' \' || first_name, \'\') と同じ）', () => {
    expect(buildContactName('田中', null)).toBe('田中')
    expect(buildContactName('田中', undefined)).toBe('田中')
  })
})

describe('buildContactPhoneDigits', () => {
  it('電話と携帯の数字だけを半角空白でつなぐ', () => {
    expect(buildContactPhoneDigits('03-1234-5678', '090-1111-2222')).toBe('0312345678 09011112222')
  })
  it('片方だけでも半角空白は残る（DB と同じ）', () => {
    expect(buildContactPhoneDigits(null, '090-1111-2222')).toBe(' 09011112222')
    expect(buildContactPhoneDigits('03-1234-5678', null)).toBe('0312345678 ')
    expect(buildContactPhoneDigits(null, null)).toBe(' ')
  })
})

describe('nullIfBlank', () => {
  it('空・空白だけは null、それ以外は前後の空白を取って返す', () => {
    expect(nullIfBlank('')).toBeNull()
    expect(nullIfBlank('   ')).toBeNull()
    expect(nullIfBlank(' 部長 ')).toBe('部長')
    expect(nullIfBlank(null)).toBeNull()
  })
})
