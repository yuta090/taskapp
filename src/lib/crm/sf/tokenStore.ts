/**
 * Salesforce のトークンの出し入れ。SF のトークンの暗号・復号・交換・更新・revoke は、このファイルだけがする。
 * ほかから encryptToken / decryptToken を SF 用に直接呼ばない。
 *
 * 裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md（B・トークンの出し入れ・切断）
 * - アクセストークンは保存しない。Salesforce の External Client App は Refresh Token Rotation が必須なので、
 *   更新の応答に新しい refresh_token があれば必ず保存し直す（古いトークンの再利用は最新のトークンまで失効させる）。
 * - 同じ接続の更新は 1 本に絞る。更新を送る前に「借り」（refresh_lock_until・refresh_lock_owner）を取り、取れなければ temporary。
 *   借りは DB の関数 crm_sf_acquire_refresh_lock が DB の時刻で取る（期限 30 秒）。差し替え・借りを外す・needs_reauth は、借りの持ち主も条件に付ける。
 *   借りの期限が切れたあとは、別の更新が同じトークンで送ってよい。理由: 期限内に終わらなかった側が SF で差し替え済みなら、
 *   古いトークンで送った側は invalid_grant になり needs_reauth に落ちる。再送しなくても新しいトークンは失われていて再接続が要るので、結果は同じ。
 * - DB の比較条件は暗号文でなく、接続の識別子（conn_id・行を作るたびに新しく発行）と世代番号（token_version）の両方。
 *   切断のあとに作り直した行は世代番号が 1 に戻るので、世代番号だけでは古い切断が新しい行を消せる。
 *   トークンを書き換える update は世代番号を必ず +1 し、conn_id は変えない。
 * - 保存の成否が分からないとき（DB のエラー・例外）は、すぐ revoke せず読み直す。暗号文が自分のものなら保存できたとみなす。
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
/** 更新の「借り」の期間（秒）。fetch の打ち切り（5 秒）と保存のやり直しより十分長く、失敗時に待たせすぎない長さ */
const REFRESH_LEASE_SECONDS = 30

export type SfConnStatus = 'active' | 'needs_reauth'

export type SfConnRow = {
  /** 行を作るたびに新しく発行する識別子（作り直した行と取り違えないため） */
  connId: string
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

/** 条件付きの書き込みが狙う行。conn_id と世代番号の両方が合う行だけに効く */
export type SfConnKey = { spaceId: string; connId: string; version: number }

/** 書き込みの結果。error は SQLSTATE（分かるとき）か 'error' */
type WriteResult = { error: string | null }
type CountResult = { count: number; error: string | null }

export interface SfConnRepo {
  read(spaceId: string): Promise<SfConnRow | null>
  insert(row: SfConnRow): Promise<WriteResult>
  /** sf_org_id が同じで、key（conn_id・世代番号）のままの行だけを直す（世代番号を +1 し、借りを外す。conn_id は変えない） */
  updateConnection(key: SfConnKey, sfOrgId: string, fields: Partial<SfConnRow>): Promise<CountResult>
  /** key のままの行だけを消す（直前のつなぎ直し・差し替え・作り直しを消さない） */
  deleteConnection(key: SfConnKey): Promise<CountResult>
  /** status='active'・key のまま・借りの持ち主が owner の行だけを needs_reauth にする（借りも外す） */
  markNeedsReauth(key: SfConnKey, owner: string, code: string): Promise<CountResult>
  /** 更新の「借り」を取る（DB の時刻で判定）。active・key のまま・借りが無いか期限切れの行だけ。count 1 で取れた */
  acquireRefreshLock(key: SfConnKey, owner: string, seconds: number): Promise<CountResult>
  /** key のまま・借りの持ち主が owner の行だけ、トークンを差し替える（世代番号 +1・借りを外す） */
  replaceToken(key: SfConnKey, owner: string, newEnc: string): Promise<CountResult>
  /** 借りだけ外す（世代番号は変えない）。持ち主が owner の行だけ */
  releaseRefreshLock(key: SfConnKey, owner: string): Promise<CountResult>
}

export interface SfDeps {
  fetch: typeof fetch
  encrypt: (plaintext: string) => Promise<string>
  /** 空の結果は null。RPC の失敗は throw */
  decrypt: (encrypted: string) => Promise<string | null>
  clientId: string
  clientSecret: string
  sleep?: (ms: number) => Promise<void>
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

function newId(): string {
  return globalThis.crypto.randomUUID()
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

  // 保存の成否が分からないとき（DB のエラー・例外）。暗号文は IV がランダムなので、自分の暗号文があれば自分が保存したと言える
  let uncertain = false
  try {
    if (existing) {
      // key のままの行だけを置き換える。0 件（別のつなぎ直し・更新・切断・作り直しが先に入った）は競合
      const key = { spaceId: input.spaceId, connId: existing.connId, version: existing.tokenVersion }
      const u = await repo.updateConnection(key, input.sfOrgId, fields)
      if (u.error) uncertain = true
      else if (u.count === 0) return refuse('changed')
    } else {
      const ins = await repo.insert({
        connId: newId(),
        spaceId: input.spaceId,
        orgId: input.orgId,
        sfOrgId: input.sfOrgId,
        tokenVersion: 1,
        ...fields,
      })
      if (ins.error === '23505') {
        // 同じ space に先に入ったのなら競合、無ければほかの space が同じ SF 組織をつないでいる
        let now: SfConnRow | null
        try {
          now = await repo.read(input.spaceId)
        } catch {
          return refuse('save_failed')
        }
        return refuse(now ? 'changed' : 'duplicate_org')
      }
      if (ins.error) uncertain = true
    }
  } catch {
    uncertain = true
  }
  if (uncertain) {
    let now: SfConnRow | null
    try {
      now = await repo.read(input.spaceId)
    } catch {
      // 保存できたか分からない。revoke せず失敗を返す（active 行に失効したトークンを残すより、SF 側にトークンが残るほうがよい）
      return { ok: false, code: 'save_failed' }
    }
    if (!now || now.refreshTokenEncrypted !== enc) return refuse('save_failed')
    // 自分の暗号文があった。保存できたとみなして続ける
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
    del = await repo.deleteConnection({ spaceId, connId: row.connId, version: row.tokenVersion })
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

async function toNeedsReauth(
  repo: SfConnRepo,
  row: SfConnRow,
  owner: string,
  code: string,
  deps: SfDeps,
  release: () => Promise<void>,
): Promise<AccessTokenResult> {
  try {
    const r = await repo.markNeedsReauth(keyOf(row), owner, code)
    if (r.error || r.count === 0) {
      // 直前につなぎ直された、または保存できなかった。次回やり直す
      await release()
      return { ok: false, code: 'temporary' }
    }
  } catch {
    await release()
    return { ok: false, code: 'temporary' }
  }
  try {
    await deps.onNeedsReauth?.(row, code)
  } catch {
    // 知らせの失敗で結果を変えない
  }
  return { ok: false, code: 'needs_reauth' }
}

function keyOf(row: SfConnRow): SfConnKey {
  return { spaceId: row.spaceId, connId: row.connId, version: row.tokenVersion }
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

  // 復号・更新の前に「借り」を取る（Rotation 下では、同じトークンでの更新が 2 本走ると最新のトークンまで失効する）
  const key = keyOf(row)
  const owner = newId()
  try {
    const claim = await repo.acquireRefreshLock(key, owner, REFRESH_LEASE_SECONDS)
    if (claim.error || claim.count !== 1) return { ok: false, code: 'temporary' }
  } catch {
    return { ok: false, code: 'temporary' }
  }
  const release = async () => {
    try {
      await repo.releaseRefreshLock(key, owner)
    } catch {
      // 借りは期限で切れる。外せなくても結果は変えない
    }
  }

  let refreshToken: string | null
  try {
    refreshToken = await deps.decrypt(row.refreshTokenEncrypted)
  } catch {
    await release()
    return { ok: false, code: 'temporary' }
  }
  if (!refreshToken) return toNeedsReauth(repo, row, owner, 'decrypt_empty', deps, release)

  const host = parseLoginHost(row.loginHost)
  if (!host) {
    await release()
    return { ok: false, code: 'temporary' }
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
    if (res.status === 400 && err === 'invalid_grant') return toNeedsReauth(repo, row, owner, 'invalid_grant', deps, release)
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
    const saved = await replaceRotatedToken(repo, key, owner, rotated, deps)
    if (saved === 'lost') {
      // 更新の途中で切断・つなぎ直しが入り、保存先が無い。受け取った新しいトークンを SF 側に残さない
      await revokeSfToken(row.loginHost, rotated, deps)
      return { ok: false, code: 'temporary' }
    }
    if (saved === 'failed') return { ok: false, code: 'temporary' }
  } else {
    await release()
  }

  const accessToken = typeof body?.access_token === 'string' ? body.access_token : ''
  // Rotation の応答には instance_url が無いことがある（SF 公式の例）。無ければ行に保存済みのものを使う
  const instanceUrl =
    body?.instance_url === undefined
      ? row.instanceUrl
      : typeof body.instance_url === 'string'
        ? parseInstanceUrl(body.instance_url)
        : null
  if (!accessToken || !instanceUrl) return { ok: false, code: 'temporary' }
  return { ok: true, accessToken, instanceUrl }
}

/**
 * 差し替えを保存する。失敗・0 件なら 1 回だけやり直す。
 * saved: 保存できた（応答が失われただけで保存済みのときも含む）
 * lost: 2 回とも保存できず、読み直すと行が無いか conn_id・世代番号が変わっていた（保存先を失った）
 * failed: 保存できなかったが、保存先は残っている（または確かめられない）
 */
async function replaceRotatedToken(
  repo: SfConnRepo,
  key: SfConnKey,
  owner: string,
  rotated: string,
  deps: SfDeps,
): Promise<'saved' | 'lost' | 'failed'> {
  let enc: string | null = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      enc ??= await deps.encrypt(rotated)
      const r = await repo.replaceToken(key, owner, enc)
      if (!r.error && r.count === 1) return 'saved'
    } catch {
      // やり直す
    }
  }
  try {
    const now = await repo.read(key.spaceId)
    if (!now || now.connId !== key.connId) return 'lost'
    if (enc && now.refreshTokenEncrypted === enc) return 'saved'
    if (now.tokenVersion !== key.version) return 'lost'
  } catch {
    // 確かめられない。取り消さない
  }
  return 'failed'
}

// ---------------------------------------------------------------------------
// DB（service role）
// ---------------------------------------------------------------------------

const COLS =
  'conn_id, space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host, refresh_token_encrypted, status, last_error_code, connected_by, token_version'

type DbRow = {
  conn_id: string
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
    connId: r.conn_id,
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
  if (f.connId !== undefined) out.conn_id = f.connId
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
    async updateConnection(key, sfOrgId, fields) {
      const { data, error } = await t()
        .update({ ...toDb(fields), token_version: key.version + 1, refresh_lock_until: null, refresh_lock_owner: null })
        .eq('space_id', key.spaceId)
        .eq('conn_id', key.connId)
        .eq('sf_org_id', sfOrgId)
        .eq('token_version', key.version)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
    async deleteConnection(key) {
      const { data, error } = await t()
        .delete()
        .eq('space_id', key.spaceId)
        .eq('conn_id', key.connId)
        .eq('token_version', key.version)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
    async markNeedsReauth(key, owner, code) {
      const { data, error } = await t()
        .update({ status: 'needs_reauth', last_error_code: code, refresh_lock_until: null, refresh_lock_owner: null })
        .eq('space_id', key.spaceId)
        .eq('conn_id', key.connId)
        .eq('status', 'active')
        .eq('token_version', key.version)
        .eq('refresh_lock_owner', owner)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
    async acquireRefreshLock(key, owner, seconds) {
      // 期限の判定は DB の now()（アプリの時計に依らない）。service role だけが実行できる関数
      const { data, error } = await db.rpc('crm_sf_acquire_refresh_lock', {
        p_space: key.spaceId,
        p_conn: key.connId,
        p_version: key.version,
        p_owner: owner,
        p_seconds: seconds,
      })
      return { count: !error && data === true ? 1 : 0, error: errCode(error) }
    },
    async replaceToken(key, owner, newEnc) {
      const { data, error } = await t()
        .update({
          refresh_token_encrypted: newEnc,
          token_version: key.version + 1,
          refresh_lock_until: null,
          refresh_lock_owner: null,
        })
        .eq('space_id', key.spaceId)
        .eq('conn_id', key.connId)
        .eq('token_version', key.version)
        .eq('refresh_lock_owner', owner)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
    async releaseRefreshLock(key, owner) {
      const { data, error } = await t()
        .update({ refresh_lock_until: null, refresh_lock_owner: null })
        .eq('space_id', key.spaceId)
        .eq('conn_id', key.connId)
        .eq('token_version', key.version)
        .eq('refresh_lock_owner', owner)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
  }
}
