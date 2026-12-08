/**
 * Salesforce のトークンの出し入れ。SF のトークンの暗号・復号・交換・更新・revoke は、このファイルだけがする。
 * ほかから encryptToken / decryptToken を SF 用に直接呼ばない。
 *
 * 裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md（B・トークンの出し入れ・切断）
 * - アクセストークンは保存しない。Salesforce の External Client App は Refresh Token Rotation が必須なので、
 *   更新の応答に新しい refresh_token があれば必ず保存し直す（古いトークンの再利用は最新のトークンまで失効させる）。
 * - 同じ接続の更新は 1 本に絞る。更新を送る前に refresh_lock_until の「借り」を取り（30 秒）、取れなければ temporary。
 * - DB の比較条件は暗号文でなく世代番号（token_version）。トークンを書き換える update は必ず +1 する。
 * - 切断は「行を消す → revoke」。revoke が失敗しても切断は成立させ、revoked: false を返す。
 * - つなぎ直しは「世代番号つきで新しいトークンを保存 → 置き換えた行の古いトークンを revoke（失敗は無視）」。
 * - needs_reauth にするのは invalid_grant と復号結果が空のときだけ。条件に status='active' と読んだ世代番号を付ける。
 * - 5xx・429・通信の失敗・復号の RPC の失敗では何も変えない。invalid_client など設定の誤りは運営へ知らせるだけ。
 * - fetch はリダイレクトを追わず、5 秒で打ち切る。トークン・code・SF のエラー文をログにも戻り値にも出さない。
 *
 * DB の読み書きは SfConnRepo（supabaseSfConnRepo）に閉じる。ここは判断と順番だけを持つ。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { decryptToken, encryptToken } from '@/lib/integrations/token-crypto'
import { loginBaseUrl, parseIdentityUrl, parseInstanceUrl, parseLoginHost } from './loginHost'

const TIMEOUT_MS = 5000
/** 更新の「借り」の期限。fetch の打ち切り（5 秒）と保存のやり直しより十分長く、失敗時に待たせすぎない長さ */
const REFRESH_LEASE_MS = 30_000

export type SfConnStatus = 'active' | 'needs_reauth'

export type SfConnRow = {
  spaceId: string
  orgId: string
  sfOrgId: string
  sfUserId: string
  instanceUrl: string
  loginHost: string
  refreshTokenEncrypted: string
  status: SfConnStatus
  lastErrorCode: string | null
  connectedBy: string | null
  /** トークンを書き換えるたびに 1 増える世代番号（DB の比較条件に使う） */
  tokenVersion: number
}

/** 書き込みの結果。error は SQLSTATE（分かるとき）か 'error' */
type WriteResult = { error: string | null }
type CountResult = { count: number; error: string | null }

export interface SfConnRepo {
  read(spaceId: string): Promise<SfConnRow | null>
  insert(row: SfConnRow): Promise<WriteResult>
  /** sf_org_id が同じで、読んだ世代番号のままの行だけを直す（世代番号を +1 し、借りを外す） */
  updateConnection(spaceId: string, sfOrgId: string, version: number, fields: Partial<SfConnRow>): Promise<CountResult>
  /** 読んだ世代番号のままの行だけを消す（直前のつなぎ直し・差し替えを消さない） */
  deleteIfVersion(spaceId: string, version: number): Promise<CountResult>
  /** status='active' かつ読んだ世代番号のままの行だけを needs_reauth にする（借りも外す） */
  markNeedsReauth(spaceId: string, version: number, code: string): Promise<CountResult>
  /** 更新の「借り」を取る。active・読んだ世代番号・借りが無いか期限切れの行だけ。件数 1 で取れた */
  acquireRefreshLock(spaceId: string, version: number, untilIso: string, nowIso: string): Promise<CountResult>
  /** 読んだ世代番号のままの行だけ、トークンを差し替える（世代番号 +1・借りを外す） */
  replaceToken(spaceId: string, version: number, newEnc: string): Promise<CountResult>
  /** 借りだけ外す（世代番号は変えない） */
  releaseRefreshLock(spaceId: string, version: number): Promise<CountResult>
}

export interface SfDeps {
  fetch: typeof fetch
  encrypt: (plaintext: string) => Promise<string>
  /** 空の結果は null。RPC の失敗は throw */
  decrypt: (encrypted: string) => Promise<string | null>
  clientId: string
  clientSecret: string
  sleep?: (ms: number) => Promise<void>
  /** 現在時刻（ミリ秒）。借りの期限に使う。既定は Date.now */
  now?: () => number
  onNeedsReauth?: (row: SfConnRow, code: string) => Promise<void> | void
  onConfigError?: (code: string) => Promise<void> | void
}

/** ルートから使う SfDeps。SF 用の暗号・復号の呼び出しはここに閉じる（fetch は呼ぶたびに globalThis から引く） */
export function createSfDeps(args: { clientId: string; clientSecret: string }): SfDeps {
  return {
    fetch: (input, init) => fetch(input, init),
    encrypt: (plaintext) => encryptToken(plaintext),
    decrypt: (encrypted) => decryptToken(encrypted),
    clientId: args.clientId,
    clientSecret: args.clientSecret,
  }
}

// ---------------------------------------------------------------------------
// 通信
// ---------------------------------------------------------------------------

async function postForm(deps: SfDeps, url: string, params: Record<string, string>): Promise<Response> {
  return deps.fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(params).toString(),
    redirect: 'manual',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    cache: 'no-store',
  })
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const j: unknown = await res.json()
    return j && typeof j === 'object' ? (j as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** SF へトークンの取り消しを送る（本文で送る）。通信の失敗・5xx は 1 回だけやり直す */
export async function revokeSfToken(loginHost: string, token: string, deps: SfDeps): Promise<boolean> {
  const host = parseLoginHost(loginHost)
  if (!host || !token) return false
  const url = `${loginBaseUrl(host)}/services/oauth2/revoke`
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await postForm(deps, url, { token })
      if (res.status === 200) return true
      if (res.status < 500) return false
    } catch {
      // 通信の失敗・打ち切り。やり直す
    }
    if (attempt === 0) await (deps.sleep ?? defaultSleep)(500)
  }
  return false
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

// ---------------------------------------------------------------------------
// 認可コードの交換
// ---------------------------------------------------------------------------

export type ExchangeResult =
  | { ok: true; refreshToken: string; instanceUrl: string; sfOrgId: string; sfUserId: string }
  | { ok: false; code: 'exchange_failed' | 'invalid_response' }

export async function exchangeSfCode(
  args: { loginHost: string; code: string; codeVerifier: string; redirectUri: string },
  deps: SfDeps,
): Promise<ExchangeResult> {
  const host = parseLoginHost(args.loginHost)
  if (!host) return { ok: false, code: 'exchange_failed' }
  let res: Response
  try {
    res = await postForm(deps, `${loginBaseUrl(host)}/services/oauth2/token`, {
      grant_type: 'authorization_code',
      code: args.code,
      code_verifier: args.codeVerifier,
      client_id: deps.clientId,
      client_secret: deps.clientSecret,
      redirect_uri: args.redirectUri,
    })
  } catch {
    return { ok: false, code: 'exchange_failed' }
  }
  if (res.status !== 200) return { ok: false, code: 'exchange_failed' }
  const body = await readJson(res)
  const refreshToken = typeof body?.refresh_token === 'string' ? body.refresh_token : ''
  const instanceUrl = typeof body?.instance_url === 'string' ? parseInstanceUrl(body.instance_url) : null
  const ids = typeof body?.id === 'string' ? parseIdentityUrl(body.id) : null
  if (!refreshToken || !instanceUrl || !ids) {
    // 保存しないトークンを SF 側に残さない
    if (refreshToken) await revokeSfToken(host, refreshToken, deps)
    return { ok: false, code: 'invalid_response' }
  }
  return { ok: true, refreshToken, instanceUrl, sfOrgId: ids.sfOrgId, sfUserId: ids.sfUserId }
}

// ---------------------------------------------------------------------------
// 保存（つなぐ・つなぎ直す）
// ---------------------------------------------------------------------------

export type SaveCode = 'org_mismatch' | 'duplicate_org' | 'changed' | 'save_failed'
export type SaveResult = { ok: true } | { ok: false; code: SaveCode }

export async function saveSfConnection(
  repo: SfConnRepo,
  input: {
    spaceId: string
    orgId: string
    userId: string
    loginHost: string
    refreshToken: string
    instanceUrl: string
    sfOrgId: string
    sfUserId: string
  },
  deps: SfDeps,
): Promise<SaveResult> {
  const refuse = async (code: SaveCode): Promise<SaveResult> => {
    await revokeSfToken(input.loginHost, input.refreshToken, deps)
    return { ok: false, code }
  }

  let existing: SfConnRow | null
  let enc: string
  try {
    existing = await repo.read(input.spaceId)
    if (existing && existing.sfOrgId !== input.sfOrgId) return refuse('org_mismatch')
    enc = await deps.encrypt(input.refreshToken)
  } catch {
    return refuse('save_failed')
  }

  const fields = {
    sfUserId: input.sfUserId,
    instanceUrl: input.instanceUrl,
    loginHost: input.loginHost,
    refreshTokenEncrypted: enc,
    status: 'active' as const,
    lastErrorCode: null,
    connectedBy: input.userId,
  }

  let saved = false
  try {
    if (existing) {
      // 読んだ世代番号のままの行だけを置き換える。0 件（別のつなぎ直し・更新・切断が先に入った）は競合
      const u = await repo.updateConnection(input.spaceId, input.sfOrgId, existing.tokenVersion, fields)
      if (u.error) return refuse('save_failed')
      if (u.count === 0) return refuse('changed')
      saved = true
    }
    if (!saved) {
      const ins = await repo.insert({
        spaceId: input.spaceId,
        orgId: input.orgId,
        sfOrgId: input.sfOrgId,
        tokenVersion: 1,
        ...fields,
      })
      if (ins.error === '23505') {
        // 同じ space に先に入ったのなら競合、無ければほかの space が同じ SF 組織をつないでいる
        const now = await repo.read(input.spaceId)
        return refuse(now ? 'changed' : 'duplicate_org')
      }
      if (ins.error) return refuse('save_failed')
    }
  } catch {
    return refuse('save_failed')
  }

  // 保存が成功してから、置き換えた行の古いトークンを取り消す（失敗は無視）
  if (existing && existing.refreshTokenEncrypted !== enc) {
    try {
      const old = await deps.decrypt(existing.refreshTokenEncrypted)
      if (old && old !== input.refreshToken) await revokeSfToken(existing.loginHost, old, deps)
    } catch {
      // 古いトークンは取り消せなくても、接続は成立している
    }
  }
  return { ok: true }
}

// ---------------------------------------------------------------------------
// 切断
// ---------------------------------------------------------------------------

export type DisconnectResult =
  | { ok: true; revoked: boolean }
  | { ok: false; code: 'not_connected' | 'changed' | 'failed' }

export async function disconnectSf(repo: SfConnRepo, spaceId: string, deps: SfDeps): Promise<DisconnectResult> {
  let row: SfConnRow | null
  try {
    row = await repo.read(spaceId)
  } catch {
    return { ok: false, code: 'failed' }
  }
  if (!row) return { ok: false, code: 'not_connected' }

  let token: string | null = null
  try {
    token = await deps.decrypt(row.refreshTokenEncrypted)
  } catch {
    token = null // 復号できなくても行は消す
  }

  let del: CountResult
  try {
    del = await repo.deleteIfVersion(spaceId, row.tokenVersion)
  } catch {
    return { ok: false, code: 'failed' }
  }
  if (del.error) return { ok: false, code: 'failed' }
  if (del.count === 0) return { ok: false, code: 'changed' }

  if (!token) return { ok: true, revoked: false }
  const revoked = await revokeSfToken(row.loginHost, token, deps)
  return { ok: true, revoked }
}

// ---------------------------------------------------------------------------
// アクセストークンの取得（同期の実行が使う）
// ---------------------------------------------------------------------------

export type AccessTokenResult =
  | { ok: true; accessToken: string; instanceUrl: string }
  | { ok: false; code: 'not_connected' | 'needs_reauth' | 'temporary' | 'config_error' }

async function toNeedsReauth(repo: SfConnRepo, row: SfConnRow, code: string, deps: SfDeps): Promise<AccessTokenResult> {
  try {
    const r = await repo.markNeedsReauth(row.spaceId, row.tokenVersion, code)
    if (r.error) return { ok: false, code: 'temporary' }
    if (r.count === 0) return { ok: false, code: 'temporary' } // 直前につなぎ直された。次回やり直す
  } catch {
    return { ok: false, code: 'temporary' }
  }
  try {
    await deps.onNeedsReauth?.(row, code)
  } catch {
    // 知らせの失敗で結果を変えない
  }
  return { ok: false, code: 'needs_reauth' }
}

export async function getSfAccessToken(repo: SfConnRepo, spaceId: string, deps: SfDeps): Promise<AccessTokenResult> {
  let row: SfConnRow | null
  try {
    row = await repo.read(spaceId)
  } catch {
    return { ok: false, code: 'temporary' }
  }
  if (!row) return { ok: false, code: 'not_connected' }
  if (row.status !== 'active') return { ok: false, code: 'needs_reauth' }

  let refreshToken: string | null
  try {
    refreshToken = await deps.decrypt(row.refreshTokenEncrypted)
  } catch {
    return { ok: false, code: 'temporary' }
  }
  if (!refreshToken) return toNeedsReauth(repo, row, 'decrypt_empty', deps)

  const host = parseLoginHost(row.loginHost)
  if (!host) return { ok: false, code: 'temporary' }

  // 更新を送る前に「借り」を取る（Rotation 下では、同じトークンでの更新が 2 本走ると最新のトークンまで失効する）
  const nowMs = (deps.now ?? Date.now)()
  try {
    const claim = await repo.acquireRefreshLock(
      spaceId,
      row.tokenVersion,
      new Date(nowMs + REFRESH_LEASE_MS).toISOString(),
      new Date(nowMs).toISOString(),
    )
    if (claim.error || claim.count !== 1) return { ok: false, code: 'temporary' }
  } catch {
    return { ok: false, code: 'temporary' }
  }
  const release = async () => {
    try {
      await repo.releaseRefreshLock(spaceId, row.tokenVersion)
    } catch {
      // 借りは期限で切れる。外せなくても結果は変えない
    }
  }

  let res: Response
  try {
    res = await postForm(deps, `${loginBaseUrl(host)}/services/oauth2/token`, {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: deps.clientId,
      client_secret: deps.clientSecret,
    })
  } catch {
    await release()
    return { ok: false, code: 'temporary' }
  }

  if (res.status >= 500 || res.status === 429) {
    await release()
    return { ok: false, code: 'temporary' }
  }
  const body = await readJson(res)
  if (res.status !== 200) {
    const err = typeof body?.error === 'string' ? body.error : ''
    // needs_reauth にする update が借りも外す
    if (res.status === 400 && err === 'invalid_grant') return toNeedsReauth(repo, row, 'invalid_grant', deps)
    await release()
    const code = /^[a-z_]{1,40}$/.test(err) ? err : 'unknown_error'
    try {
      await deps.onConfigError?.(code)
    } catch {
      // 知らせの失敗で結果を変えない
    }
    return { ok: false, code: 'config_error' }
  }

  // 新しい refresh_token が来たら、古いものはもう使えない。アクセストークンより先に保存する
  const rotated = typeof body?.refresh_token === 'string' ? body.refresh_token : ''
  if (rotated && rotated !== refreshToken) {
    if (!(await replaceRotatedToken(repo, row, rotated, deps))) return { ok: false, code: 'temporary' }
  } else {
    await release()
  }

  const accessToken = typeof body?.access_token === 'string' ? body.access_token : ''
  const instanceUrl = typeof body?.instance_url === 'string' ? parseInstanceUrl(body.instance_url) : null
  if (!accessToken || !instanceUrl) return { ok: false, code: 'temporary' }
  return { ok: true, accessToken, instanceUrl }
}

/** 差し替えを保存する。失敗・0 件なら 1 回だけやり直し、それでもだめなら false（成功を返さない） */
async function replaceRotatedToken(repo: SfConnRepo, row: SfConnRow, rotated: string, deps: SfDeps): Promise<boolean> {
  let enc: string | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      enc ??= await deps.encrypt(rotated)
      const r = await repo.replaceToken(row.spaceId, row.tokenVersion, enc)
      if (!r.error && r.count === 1) return true
    } catch {
      // やり直す
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// DB（service role）
// ---------------------------------------------------------------------------

const COLS =
  'space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host, refresh_token_encrypted, status, last_error_code, connected_by, token_version'

type DbRow = {
  space_id: string
  org_id: string
  sf_org_id: string
  sf_user_id: string
  instance_url: string
  login_host: string
  refresh_token_encrypted: string
  status: SfConnStatus
  last_error_code: string | null
  connected_by: string | null
  token_version: number | string
}

function fromDb(r: DbRow): SfConnRow {
  return {
    spaceId: r.space_id,
    orgId: r.org_id,
    sfOrgId: r.sf_org_id,
    sfUserId: r.sf_user_id,
    instanceUrl: r.instance_url,
    loginHost: r.login_host,
    refreshTokenEncrypted: r.refresh_token_encrypted,
    status: r.status,
    lastErrorCode: r.last_error_code,
    connectedBy: r.connected_by,
    tokenVersion: Number(r.token_version),
  }
}

function toDb(f: Partial<SfConnRow>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (f.spaceId !== undefined) out.space_id = f.spaceId
  if (f.orgId !== undefined) out.org_id = f.orgId
  if (f.sfOrgId !== undefined) out.sf_org_id = f.sfOrgId
  if (f.sfUserId !== undefined) out.sf_user_id = f.sfUserId
  if (f.instanceUrl !== undefined) out.instance_url = f.instanceUrl
  if (f.loginHost !== undefined) out.login_host = f.loginHost
  if (f.refreshTokenEncrypted !== undefined) out.refresh_token_encrypted = f.refreshTokenEncrypted
  if (f.status !== undefined) out.status = f.status
  if (f.lastErrorCode !== undefined) out.last_error_code = f.lastErrorCode
  if (f.tokenVersion !== undefined) out.token_version = f.tokenVersion
  if (f.connectedBy !== undefined) {
    out.connected_by = f.connectedBy
    out.connected_at = new Date().toISOString()
  }
  return out
}

function errCode(error: { code?: string } | null): string | null {
  if (!error) return null
  return typeof error.code === 'string' && error.code ? error.code : 'error'
}

/** service role のクライアントで crm_sf_connections を読み書きする */
export function supabaseSfConnRepo(db: SupabaseClient): SfConnRepo {
  const t = () => db.from('crm_sf_connections')
  return {
    async read(spaceId) {
      const { data, error } = await t().select(COLS).eq('space_id', spaceId).maybeSingle()
      if (error) throw new Error('crm_sf_connections read failed')
      return data ? fromDb(data as DbRow) : null
    },
    async insert(row) {
      const { error } = await t().insert(toDb(row))
      return { error: errCode(error) }
    },
    async updateConnection(spaceId, sfOrgId, version, fields) {
      const { data, error } = await t()
        .update({ ...toDb(fields), token_version: version + 1, refresh_lock_until: null })
        .eq('space_id', spaceId)
        .eq('sf_org_id', sfOrgId)
        .eq('token_version', version)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
    async deleteIfVersion(spaceId, version) {
      const { data, error } = await t()
        .delete()
        .eq('space_id', spaceId)
        .eq('token_version', version)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
    async markNeedsReauth(spaceId, version, code) {
      const { data, error } = await t()
        .update({ status: 'needs_reauth', last_error_code: code, refresh_lock_until: null })
        .eq('space_id', spaceId)
        .eq('status', 'active')
        .eq('token_version', version)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
    async acquireRefreshLock(spaceId, version, untilIso, nowIso) {
      const { data, error } = await t()
        .update({ refresh_lock_until: untilIso })
        .eq('space_id', spaceId)
        .eq('token_version', version)
        .eq('status', 'active')
        .or(`refresh_lock_until.is.null,refresh_lock_until.lt.${nowIso}`)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
    async replaceToken(spaceId, version, newEnc) {
      const { data, error } = await t()
        .update({ refresh_token_encrypted: newEnc, token_version: version + 1, refresh_lock_until: null })
        .eq('space_id', spaceId)
        .eq('token_version', version)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
    async releaseRefreshLock(spaceId, version) {
      const { data, error } = await t()
        .update({ refresh_lock_until: null })
        .eq('space_id', spaceId)
        .eq('token_version', version)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
  }
}
