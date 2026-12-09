import { describe, expect, it } from 'vitest'
import {
  parseLoginHost,
  loginBaseUrl,
  parseInstanceUrl,
  normalizeSfId,
  parseIdentityUrl,
} from '@/lib/crm/sf/loginHost'

describe('parseLoginHost', () => {
  it.each([
    ['login.salesforce.com', 'login.salesforce.com'],
    ['test.salesforce.com', 'test.salesforce.com'],
    ['acme.my.salesforce.com', 'acme.my.salesforce.com'],
    ['acme--dev.sandbox.my.salesforce.com', 'acme--dev.sandbox.my.salesforce.com'],
    ['ACME.My.Salesforce.com', 'acme.my.salesforce.com'],
    ['  login.salesforce.com  ', 'login.salesforce.com'],
  ])('受ける: %s', (input, want) => {
    expect(parseLoginHost(input)).toBe(want)
  })

  it.each([
    'evil.com',
    'x.my.salesforce.com.evil.com',
    'login.salesforce.com:443',
    'https://login.salesforce.com',
    'http://login.salesforce.com',
    'login.salesforce.com/path',
    'user@login.salesforce.com',
    'salesforce.com',
    'my.salesforce.com',
    'a.b.c.my.salesforce.com',
    'evil.salesforce.com',
    'ac_me.my.salesforce.com',
    '.my.salesforce.com',
    'a..my.salesforce.com',
    '',
    'login.salesforce.com.',
  ])('断る: %s', (input) => {
    expect(parseLoginHost(input)).toBeNull()
  })

  it('文字列でない値を断る', () => {
    expect(parseLoginHost(undefined as unknown as string)).toBeNull()
    expect(parseLoginHost(123 as unknown as string)).toBeNull()
  })
})

describe('loginBaseUrl', () => {
  it('https とホスト名だけで組み立てる', () => {
    expect(loginBaseUrl('login.salesforce.com')).toBe('https://login.salesforce.com')
  })
})

describe('parseInstanceUrl', () => {
  it.each([
    ['https://acme.my.salesforce.com', 'https://acme.my.salesforce.com'],
    ['https://na1.salesforce.com', 'https://na1.salesforce.com'],
    ['https://ACME.my.salesforce.com/', 'https://acme.my.salesforce.com'],
  ])('受ける: %s', (input, want) => {
    expect(parseInstanceUrl(input)).toBe(want)
  })

  it.each([
    'http://acme.my.salesforce.com',
    'https://acme.my.salesforce.com.evil.com',
    'https://evil.com',
    'https://acme.my.salesforce.com:8443',
    'https://user:pw@acme.my.salesforce.com',
    'https://acme.my.salesforce.com/services',
    'https://acme.my.salesforce.com?x=1',
    'https://salesforce.com',
    'not a url',
    '',
  ])('断る: %s', (input) => {
    expect(parseInstanceUrl(input)).toBeNull()
  })
})

describe('normalizeSfId', () => {
  it('15 桁を 18 桁にそろえる', () => {
    expect(normalizeSfId('00D000000000062', '00D')).toBe('00D000000000062EAA')
    expect(normalizeSfId('005A0000000abcD', '005')).toBe('005A0000000abcDIAQ')
  })

  it('正しい 18 桁はそのまま返す', () => {
    expect(normalizeSfId('00D000000000062EAA', '00D')).toBe('00D000000000062EAA')
  })

  it('18 桁の末尾 3 文字が合わなければ断る', () => {
    expect(normalizeSfId('00D000000000062EAB', '00D')).toBeNull()
  })

  it('接頭辞・桁・文字が違えば断る', () => {
    expect(normalizeSfId('005000000000062', '00D')).toBeNull()
    expect(normalizeSfId('00D00000000006', '00D')).toBeNull()
    expect(normalizeSfId('00D00000000006-', '00D')).toBeNull()
    expect(normalizeSfId('', '00D')).toBeNull()
  })
})

describe('parseIdentityUrl', () => {
  it('id の URL から組織とユーザーを 18 桁で取る', () => {
    expect(
      parseIdentityUrl('https://login.salesforce.com/id/00D000000000062/005A0000000abcD'),
    ).toEqual({ sfOrgId: '00D000000000062EAA', sfUserId: '005A0000000abcDIAQ' })
  })

  it.each([
    'https://evil.com/id/00D000000000062/005A0000000abcD',
    'http://login.salesforce.com/id/00D000000000062/005A0000000abcD',
    'https://login.salesforce.com/id/005A0000000abcD/00D000000000062',
    'https://login.salesforce.com/id/00D000000000062',
    'https://login.salesforce.com/id/00D000000000062/005A0000000abcD/extra',
    'https://login.salesforce.com/other/00D000000000062/005A0000000abcD',
    'garbage',
  ])('断る: %s', (input) => {
    expect(parseIdentityUrl(input)).toBeNull()
  })
})
