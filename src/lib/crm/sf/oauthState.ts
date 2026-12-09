/**
 * Salesforce 接続の OAuth の state（HMAC 署名）と PKCE。
 *
 * 裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md（A）
 * - DB に state の行は持たない。state に code_challenge（cc）を入れ、code_verifier は短命の httpOnly cookie に置く。
 * - 署名は HMAC(secret, 'crm-sf-oauth-v1\n' + body)。用途の文字列を混ぜ、ほかの連携の state と通用させない。
 * - 期限は 10 分。未来の ts も断る（時計のずれは 60 秒まで）。
 * - 秘密は OAUTH_STATE_SECRET だけを使う（呼ぶ側で渡す。GOOGLE_STATE_SECRET へは落とさない）。
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { parseLoginHost } from './loginHost'

export const SF_STATE_MAX_AGE_MS = 10 * 60 * 1000
const FUTURE_SKEW_MS = 60 * 1000
const PURPOSE = 'crm-sf-oauth-v1\n'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const B64URL_43_RE = /^[A-Za-z0-9_-]{43}$/

export type SfStatePayload = {
  k: 'crm_sf'
  v: 1
  spaceId: string
  orgId: string
  userId: string
  loginHost: string
  cc: string
  ts: number
}

function mac(secret: string, body: string): Buffer {
  return createHmac('sha256', secret).update(PURPOSE + body).digest()
}

export function signSfState(payload: SfStatePayload, secret: string): string {
  if (!secret) throw new Error('OAUTH_STATE_SECRET must be configured')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${mac(secret, body).toString('base64url')}`
}

function isPayload(x: unknown): x is SfStatePayload {
  if (!x || typeof x !== 'object') return false
  const p = x as Record<string, unknown>
  return (
    p.k === 'crm_sf' &&
    p.v === 1 &&
    typeof p.spaceId === 'string' && UUID_RE.test(p.spaceId) &&
    typeof p.orgId === 'string' && UUID_RE.test(p.orgId) &&
    typeof p.userId === 'string' && UUID_RE.test(p.userId) &&
    typeof p.loginHost === 'string' && parseLoginHost(p.loginHost) === p.loginHost &&
    typeof p.cc === 'string' && B64URL_43_RE.test(p.cc) &&
    typeof p.ts === 'number' && Number.isFinite(p.ts)
  )
}

/** 署名・形・期限を確かめ、中身を返す。どれか外れたら null */
export function verifySfState(state: string, secret: string, now: number = Date.now()): SfStatePayload | null {
  if (!secret || typeof state !== 'string') return null
  const parts = state.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null
  const [body, sig] = parts
  const want = mac(secret, body)
  const got = Buffer.from(sig, 'base64url')
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (!isPayload(parsed)) return null
  if (parsed.ts > now + FUTURE_SKEW_MS) return null
  if (now - parsed.ts > SF_STATE_MAX_AGE_MS) return null
  return {
    k: parsed.k,
    v: parsed.v,
    spaceId: parsed.spaceId,
    orgId: parsed.orgId,
    userId: parsed.userId,
    loginHost: parsed.loginHost,
    cc: parsed.cc,
    ts: parsed.ts,
  }
}

export function pkceChallengeOf(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: pkceChallengeOf(verifier) }
}

/** code_verifier を置く cookie の名前。本番は __Host-（Path=/・Secure が必須。サブドメインからの差し込みを防ぐ） */
export function pkceCookieName(challenge: string, secure: boolean): string {
  const base = `crm_sf_pkce_${challenge.slice(0, 16)}`
  return secure ? `__Host-${base}` : base
}
