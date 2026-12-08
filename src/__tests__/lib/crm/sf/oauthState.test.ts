import { createHash, createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  signSfState,
  verifySfState,
  createPkcePair,
  pkceChallengeOf,
  pkceCookieName,
  SF_STATE_MAX_AGE_MS,
  type SfStatePayload,
} from '@/lib/crm/sf/oauthState'

const SECRET = 'test-secret-0123456789'
const NOW = 1_800_000_000_000

function payload(overrides: Partial<SfStatePayload> = {}): SfStatePayload {
  return {
    k: 'crm_sf',
    v: 1,
    spaceId: '11111111-1111-4111-8111-111111111111',
    orgId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
    loginHost: 'login.salesforce.com',
    cc: 'A'.repeat(43),
    ts: NOW,
    ...overrides,
  }
}

describe('signSfState / verifySfState', () => {
  it('署名した state を同じ秘密で読める', () => {
    const s = signSfState(payload(), SECRET)
    expect(verifySfState(s, SECRET, NOW + 1000)).toEqual(payload())
  })

  it('別の秘密では読めない', () => {
    const s = signSfState(payload(), SECRET)
    expect(verifySfState(s, 'other-secret-0123456789', NOW)).toBeNull()
  })

  it('中身を書き換えると断る', () => {
    const s = signSfState(payload(), SECRET)
    const [, sig] = s.split('.')
    const forged = Buffer.from(JSON.stringify(payload({ userId: '44444444-4444-4444-8444-444444444444' }))).toString('base64url')
    expect(verifySfState(`${forged}.${sig}`, SECRET, NOW)).toBeNull()
  })

  it('10 分を過ぎたら断る', () => {
    const s = signSfState(payload(), SECRET)
    expect(SF_STATE_MAX_AGE_MS).toBe(10 * 60 * 1000)
    expect(verifySfState(s, SECRET, NOW + SF_STATE_MAX_AGE_MS)).not.toBeNull()
    expect(verifySfState(s, SECRET, NOW + SF_STATE_MAX_AGE_MS + 1)).toBeNull()
  })

  it('未来の ts を断る（時計のずれは 60 秒まで許す）', () => {
    const s = signSfState(payload({ ts: NOW + 61_000 }), SECRET)
    expect(verifySfState(s, SECRET, NOW)).toBeNull()
    const ok = signSfState(payload({ ts: NOW + 30_000 }), SECRET)
    expect(verifySfState(ok, SECRET, NOW)).not.toBeNull()
  })

  it('用途の文字列を混ぜずに署名した state（ほかの連携の形）を断る', () => {
    const body = Buffer.from(JSON.stringify(payload())).toString('base64url')
    const sig = createHmac('sha256', SECRET).update(body).digest('base64url')
    expect(verifySfState(`${body}.${sig}`, SECRET, NOW)).toBeNull()
  })

  it('既存の連携の state の形（{payload, signature} の base64url）を断る', () => {
    const p = JSON.stringify({ provider: 'notion', orgId: 'x', userId: 'y', ts: NOW })
    const signature = createHmac('sha256', SECRET).update(p).digest('hex')
    const legacy = Buffer.from(JSON.stringify({ payload: p, signature })).toString('base64url')
    expect(verifySfState(legacy, SECRET, NOW)).toBeNull()
  })

  it('k・v・項目の形が違えば、署名が正しくても断る', () => {
    for (const bad of [
      payload({ k: 'notion' as 'crm_sf' }),
      payload({ v: 2 as 1 }),
      payload({ spaceId: 'not-uuid' }),
      payload({ loginHost: 'evil.com' }),
      payload({ cc: 'short' }),
      payload({ ts: 'x' as unknown as number }),
    ]) {
      expect(verifySfState(signSfState(bad, SECRET), SECRET, NOW)).toBeNull()
    }
  })

  it('壊れた文字列・空を断る', () => {
    for (const s of ['', 'abc', 'a.b.c', '.', 'x.']) {
      expect(verifySfState(s, SECRET, NOW)).toBeNull()
    }
  })

  it('秘密が空なら署名も検証もしない', () => {
    expect(() => signSfState(payload(), '')).toThrow()
    expect(verifySfState(signSfState(payload(), SECRET), '', NOW)).toBeNull()
  })
})

describe('PKCE', () => {
  it('verifier は 32 バイトの base64url（43 文字）、challenge は S256', () => {
    const { verifier, challenge } = createPkcePair()
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'))
    expect(pkceChallengeOf(verifier)).toBe(challenge)
  })

  it('毎回違う verifier を作る', () => {
    expect(createPkcePair().verifier).not.toBe(createPkcePair().verifier)
  })

  it('cookie の名前: 本番は __Host- で始まり、challenge の先頭 16 文字を付ける', () => {
    const cc = 'abcdefghijklmnop' + 'q'.repeat(27)
    expect(pkceCookieName(cc, true)).toBe('__Host-crm_sf_pkce_abcdefghijklmnop')
    expect(pkceCookieName(cc, false)).toBe('crm_sf_pkce_abcdefghijklmnop')
  })
})
