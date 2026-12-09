import { describe, expect, it } from 'vitest'
import {
  SF_RESULT_CODES,
  SF_LOGIN_PRESETS,
  parseSfResult,
  sfResultMessage,
  resolveLoginHostInput,
} from '@/lib/crm/sf/resultCodes'

describe('parseSfResult', () => {
  it('列挙の値だけを返す', () => {
    for (const code of SF_RESULT_CODES) expect(parseSfResult(code)).toBe(code)
  })

  it('列挙に無い値・空・null は null', () => {
    expect(parseSfResult(null)).toBeNull()
    expect(parseSfResult('')).toBeNull()
    expect(parseSfResult('access_denied')).toBeNull()
    expect(parseSfResult('connected ')).toBeNull()
    expect(parseSfResult('<script>')).toBeNull()
  })
})

describe('sfResultMessage', () => {
  it('すべての値に文言がある', () => {
    for (const code of SF_RESULT_CODES) {
      const m = sfResultMessage(code)
      expect(m.text.length).toBeGreaterThan(0)
      expect(['success', 'info', 'error']).toContain(m.tone)
    }
  })

  it('connected は success、cancelled は info、ほかは error', () => {
    expect(sfResultMessage('connected').tone).toBe('success')
    expect(sfResultMessage('cancelled').tone).toBe('info')
    expect(sfResultMessage('duplicate_org').tone).toBe('error')
  })
})

describe('競合・確認失敗の結果コード', () => {
  it('changed・failed は列挙にあり、error の文言を持つ', () => {
    expect(parseSfResult('changed')).toBe('changed')
    expect(parseSfResult('failed')).toBe('failed')
    expect(sfResultMessage('changed')).toEqual({
      tone: 'error',
      text: 'ほかの操作と重なりました。もう一度つないでください。',
    })
    expect(sfResultMessage('failed').tone).toBe('error')
  })
})

describe('resolveLoginHostInput', () => {
  it('本番・Sandbox はプリセットのホストを返す', () => {
    expect(resolveLoginHostInput('production', '')).toBe('login.salesforce.com')
    expect(resolveLoginHostInput('sandbox', 'ignored')).toBe('test.salesforce.com')
  })

  it('My Domain はホスト名を受け、https:// や末尾の / を取り除く', () => {
    expect(resolveLoginHostInput('my_domain', 'acme.my.salesforce.com')).toBe('acme.my.salesforce.com')
    expect(resolveLoginHostInput('my_domain', ' https://Acme.my.salesforce.com/ ')).toBe('acme.my.salesforce.com')
    expect(resolveLoginHostInput('my_domain', 'acme--dev.sandbox.my.salesforce.com')).toBe(
      'acme--dev.sandbox.my.salesforce.com',
    )
  })

  it('My Domain の不正な値は null', () => {
    expect(resolveLoginHostInput('my_domain', '')).toBeNull()
    expect(resolveLoginHostInput('my_domain', 'evil.com')).toBeNull()
    expect(resolveLoginHostInput('my_domain', 'x.my.salesforce.com.evil.com')).toBeNull()
    expect(resolveLoginHostInput('my_domain', 'acme.my.salesforce.com:443')).toBeNull()
    expect(resolveLoginHostInput('my_domain', 'http://acme.my.salesforce.com')).toBeNull()
    expect(resolveLoginHostInput('my_domain', 'https://acme.my.salesforce.com/path')).toBeNull()
  })

  it('プリセットは 3 つ', () => {
    expect(SF_LOGIN_PRESETS.map((p) => p.id)).toEqual(['production', 'sandbox', 'my_domain'])
  })
})
