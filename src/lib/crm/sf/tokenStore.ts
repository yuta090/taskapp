/**
 * Salesforce のトークンの出し入れ。SF のトークンの暗号・復号・交換・更新・revoke は、このファイルだけがする。
 * ほかから encryptToken / decryptToken を SF 用に直接呼ばない。
 *
 * 裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md（B・トークンの出し入れ・切断）
 * - アクセストークンは保存しない。Salesforce の External Client App は Refresh Token Rotation が必須なので、
 *   更新の応答に新しい refresh_token があれば必ず保存し直す（古いトークンの再利用は最新のトークンまで失効させる）。
 * - 同じ接続の更新は 1 本に絞る。更新を送る前に「借り」（refresh_lock_until・refresh_lock_owner）を取り、取れなければ temporary。
 *   借りは DB の関数 crm_sf_acquire_refresh_lock が DB の時刻で取る（期限 30 秒）。差し替え・借りを外す・needs_reauth は、借りの持ち主も条件に付ける。
 * - 送る直前に crm_sf_begin_refresh で「送信した」印（refresh_sent_at）を DB に付け、true のときだけ送る。
 *   結果が分かったら印を外す: 200 で新しい refresh_token を保存できた・429（SF は受け付けていない）・invalid_client など。invalid_grant は needs_reauth。
 *   通信の失敗・打ち切り・5xx（503 を含む。SF 側で処理済みかもしれない）・新しい refresh_token の無い 200 は結果が分からないので、
 *   印も借りも残して temporary を返す（新しい refresh_token の無い 200 は rotation_missing として運営にも知らせる）。
 *   印が残ったまま借りの期限が切れた行は、crm_sf_acquire_refresh_lock が needs_reauth（refresh_unknown）にして借りを渡さない。
 *   結果の分からない世代の古いトークンを送り直すと、保存済みの最新のトークンまで失効するので、二度と送らない（つなぎ直しで直る）。
 * - DB の比較条件は暗号文でなく、接続の識別子（conn_id・行を作るたびに新しく発行）と世代番号（token_version）の両方。
 *   切断のあとに作り直した行は世代番号が 1 に戻るので、世代番号だけでは古い切断が新しい行を消せる。
 *   トークンを書き換える update は世代番号を必ず +1 し、conn_id は変えない。
 * - つなぐときの保存の成否は、書き込みが成り立たなかったと確定するコード（dbRefused）のときだけ新しいトークンを revoke する。
 *   どのコードを確定とみなすかは dbRefused のコメントにまとめた。それ以外・通信の失敗・コードなし・例外は結果が分からないので revoke せず save_failed。トークンは SF 側に残るが、どこにも保存されず誰も持たない。
 *   保存済みかもしれないトークンを revoke して、失効したトークンを持つ active 行を作るよりよい。
 * - 更新で受け取った新しいトークンを 2 回保存できなかったら、読み直さず先に needs_reauth（rotation_save_failed）を書き込みとして当てる。
 *   書けたら行は締め切れた（遅れて届く差し替えは借りの持ち主の条件で 0 件になる）ので、新しいトークンを revoke する。
 *   書けなかったら読み直し、自分の暗号文があれば保存済み。無くて行が消えた・つなぎ直されたなら revoke する。書き込みや読み直しが失敗したら revoke しない。
 * - 切断は「行を消す → revoke」。revoke が失敗しても切断は成立させ、revoked: false を返す。
 *   削除を DB が断ったと確定したとき（dbRefused）は revoke せず failed（接続は残るので、トークンも生かしておく）。
 *   削除の成否が分からない（例外・結果の分からないコード）ときは、復号できたトークンを revoke してから failed を返す。
 *   利用者は切断を望んでおり、行が残っても次の更新で invalid_grant → needs_reauth になるだけ。黙ってトークンが生き続けるよりよい。
 * - つなぎ直しは「世代番号つきで新しいトークンを保存 → 置き換えた行の古いトークンを revoke（失敗は無視）」。
 * - needs_reauth にするのは invalid_grant と復号結果が空のときだけ。条件に status='active' と読んだ世代番号を付ける。
 * - 更新の 5xx・429・通信の失敗・復号の RPC の失敗では行の状態を変えない（印と借りの扱いは上のとおり）。invalid_client など設定の誤りは運営へ知らせるだけ。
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
  /** needs_reauth になった時刻（updated_at）。status が needs_reauth の行を読んだときだけ入る。再接続の知らせの世代に使う */
  needsReauthAt?: string | null
}

/** 条件付きの書き込みが狙う行。conn_id と世代番号の両方が合う行だけに効く */
export type SfConnKey = { spaceId: string; connId: string; version: number }

/** 書き込みの結果。error は SQLSTATE（分かるとき）か 'error' */
type WriteResult = { error: string | null }
type CountResult = { count: number; error: string | null }

export interface SfConnRepo {
  read(spaceId: string): Promise<SfConnRow | null>
  insert(row: SfConnRow): Promise<WriteResult>
  /** sf_org_id が同じで、key（conn_id・世代番号）のままの行だけを直す（世代番号を +1 し、借りと印を外す。conn_id は変えない） */
  updateConnection(key: SfConnKey, sfOrgId: string, fields: Partial<SfConnRow>): Promise<CountResult>
  /** key のままの行だけを消す（直前のつなぎ直し・差し替え・作り直しを消さない） */
  deleteConnection(key: SfConnKey): Promise<CountResult>
  /** status='active'・key のままの行を needs_reauth にする（借りと送信の印も外す）。owner を渡したら借りの持ち主でも絞る（null は絞らない） */
  markNeedsReauth(key: SfConnKey, owner: string | null, code: string): Promise<CountResult>
  /** 更新の「借り」を取る（DB の時刻で判定）。active・key のまま・借りが無いか期限切れの行だけ。count 1 で取れた */
  acquireRefreshLock(key: SfConnKey, owner: string, seconds: number): Promise<CountResult>
  /** 送信の直前に印（refresh_sent_at）を付ける（DB の時刻で判定）。借りの持ち主・key・借りが有効・印が無い・active の行だけ。count 1 で送ってよい */
  beginRefresh(key: SfConnKey, owner: string): Promise<CountResult>
  /** key のまま・借りの持ち主が owner の行だけ、トークンを差し替える（世代番号 +1・借りと印を外す） */
  replaceToken(key: SfConnKey, owner: string, newEnc: string): Promise<CountResult>
  /** 借りと送信の印を外す（世代番号は変えない）。持ち主が owner の行だけ */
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

/**
 * 書き込みが成り立たなかったと確定できるエラーだけ true。コードを個別に許す（クラス単位にしない）。
 * - SQLSTATE のクラス 22（データ）・23（制約）・42（権限・構文）: 文の実行前か実行中に断られ、コミットに届かない。
 * - 40001・40P01（直列化の失敗・デッドロック）・57014（文の打ち切り）: サーバーがその文を取り消したと返したもの。
 * - PGRST100〜PGRST108（リクエストの解釈の誤り）・PGRST2xx（スキーマの照合）: DB に届く前に断られる。
 * 40003（文の完了が不明）・08（接続。08007 はコミットの成否不明）・ほかの 57・XX・PGRST0xx・PGRST111/112 など
 * （トランザクションの後の応答作りでも返る）・PGRST3xx・コードなし・例外は、書けたかもしれないので false
 */
function dbRefused(error: string | null): boolean {
  if (!error) return false
  if (/^(22|23|42)[0-9A-Z]{3}$/.test(error)) return true
  if (error === '40001' || error === '40P01' || error === '57014') return true
  return /^PGRST(10[0-8]|2[0-9]{2})$/.test(error)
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

  // DB が断ったと確定したときだけ revoke する。結果が分からないとき（通信の失敗・コードなし・例外）は revoke せず save_failed
  const failed = (error: string | null) => (dbRefused(error) ? refuse('save_failed') : { ok: false, code: 'save_failed' } as SaveResult)
  try {
    if (existing) {
      // key のままの行だけを置き換える。0 件（別のつなぎ直し・更新・切断・作り直しが先に入った）は競合
      const key = { spaceId: input.spaceId, connId: existing.connId, version: existing.tokenVersion }
      const u = await repo.updateConnection(key, input.sfOrgId, fields)
      if (u.error) return failed(u.error)
      if (u.count === 0) return refuse('changed')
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
      if (ins.error) return failed(ins.error)
    }
  } catch {
    return { ok: false, code: 'save_failed' }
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

  // 削除を DB が断ったと確定したとき（dbRefused）は、接続が残るので revoke せず failed を返す。
  // 成否が分からない（例外・結果の分からないコード）ときは、復号できたトークンを revoke してから failed を返す。
  // 利用者は切断を望んでおり、削除が通っていなくても行は失効したトークンを持つだけで、次の更新で invalid_grant → needs_reauth になる。
  // 削除が通っているのに revoke しないで、トークンが黙って生き続けるよりよい
  const failedAfterRevoke = async (): Promise<DisconnectResult> => {
    if (token) await revokeSfToken(row.loginHost, token, deps)
    return { ok: false, code: 'failed' }
  }
  let del: CountResult
  try {
    del = await repo.deleteConnection({ spaceId, connId: row.connId, version: row.tokenVersion })
  } catch {
    return failedAfterRevoke()
  }
  if (del.error) return dbRefused(del.error) ? { ok: false, code: 'failed' } : failedAfterRevoke()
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
  owner: string | null,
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
  await notifyAfterTransition(repo, row, deps, code)
  return { ok: false, code: 'needs_reauth' }
}

/**
 * needs_reauth へ遷移させたあとの知らせ。知らせの世代は「needs_reauth になった時刻」で、どの経路でも
 * 遷移後の行を読み直して渡す（遷移前の行を渡すと世代が経路ごとに変わり、同じ認証切れの知らせが重複する）。
 * 読み直せなければ、次の呼び出しで（行は needs_reauth なので）知らせる
 */
async function notifyAfterTransition(repo: SfConnRepo, row: SfConnRow, deps: SfDeps, code: string): Promise<void> {
  try {
    const fresh = await repo.read(row.spaceId)
    if (fresh && fresh.connId === row.connId && fresh.status === 'needs_reauth') await notifyNeedsReauth(deps, fresh, fresh.lastErrorCode ?? code)
  } catch {
    // 読み直しの失敗で結果を変えない
  }
}

async function notifyNeedsReauth(deps: SfDeps, row: SfConnRow, code: string): Promise<void> {
  try {
    await deps.onNeedsReauth?.(row, code)
  } catch {
    // 知らせの失敗で結果を変えない
  }
}

/**
 * 借りが取れなかったとき。DB の関数が「結果の分からない世代」を refresh_unknown の needs_reauth にした場合があるので、
 * 読み直して、そうなっていれば再接続の知らせを出す。ほかの更新が動いているだけなら temporary のまま。
 */
async function afterLockDenied(repo: SfConnRepo, spaceId: string, row: SfConnRow, deps: SfDeps): Promise<AccessTokenResult> {
  try {
    const fresh = await repo.read(spaceId)
    if (fresh && fresh.connId === row.connId && fresh.status === 'needs_reauth') {
      await notifyNeedsReauth(deps, fresh, fresh.lastErrorCode ?? 'refresh_unknown')
      return { ok: false, code: 'needs_reauth' }
    }
  } catch {
    // 読み直せなければ次回
  }
  return { ok: false, code: 'temporary' }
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
  if (row.status !== 'active') {
    // 前の知らせの保存に失敗していても、呼ぶたびに渡せば次で届く（同じ世代は DB の dedupe_key で 1 通に落ちる）
    await notifyNeedsReauth(deps, row, row.lastErrorCode ?? 'needs_reauth')
    return { ok: false, code: 'needs_reauth' }
  }

  // 復号・更新の前に「借り」を取る（Rotation 下では、同じトークンでの更新が 2 本走ると最新のトークンまで失効する）。
  // 送信済みのまま借りが切れた行は、この関数が needs_reauth にして false を返す
  const key = keyOf(row)
  const owner = newId()
  try {
    const claim = await repo.acquireRefreshLock(key, owner, REFRESH_LEASE_SECONDS)
    if (claim.error) return { ok: false, code: 'temporary' }
    if (claim.count !== 1) return await afterLockDenied(repo, spaceId, row, deps)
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

  // 送る直前に印を付ける。true のときだけ送る
  try {
    const begin = await repo.beginRefresh(key, owner)
    if (begin.error || begin.count !== 1) {
      await release()
      return { ok: false, code: 'temporary' }
    }
  } catch {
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
    // 通信の失敗・打ち切り。SF が差し替え済みかもしれない（結果が分からない）ので、借りも印も残す
    return { ok: false, code: 'temporary' }
  }

  if (res.status === 429) {
    // SF が処理していないと言える応答（回数の制限で受け付けていない）。印を外して次回に回す
    await release()
    return { ok: false, code: 'temporary' }
  }
  if (res.status >= 500) {
    // 500・502・503・504 など。503 も上流の切断で返ることがある。SF 側で処理済み（差し替え済み）かもしれないので、通信の失敗と同じく印も借りも残す
    return { ok: false, code: 'temporary' }
  }
  const body = await readJson(res)
  if (res.status !== 200) {
    const err = typeof body?.error === 'string' ? body.error : ''
    // needs_reauth にする update が借りと印も外す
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
  // 200 なのに本文が読めない。SF が差し替え済みかもしれないので、借りも印も残す
  if (!body) return { ok: false, code: 'temporary' }

  // Rotation は必須（External Client App では切れない）。新しい refresh_token が無い・空・古いものと同じ 200 は、
  // 差し替えたかどうかを確かめられないので、結果が分からない扱いにして印も借りも残す（次の呼び出しで refresh_unknown になる）。
  // 設定の誤りかもしれないので運営に知らせる
  const rotated = typeof body.refresh_token === 'string' ? body.refresh_token : ''
  if (!rotated || rotated === refreshToken) {
    try {
      await deps.onConfigError?.('rotation_missing')
    } catch {
      // 知らせの失敗で結果を変えない
    }
    return { ok: false, code: 'temporary' }
  }
  // 古いものはもう使えない。アクセストークンより先に保存する
  {
    const saved = await replaceRotatedToken(repo, row, owner, rotated, deps)
    if (saved === 'reauth') {
      await notifyAfterTransition(repo, row, deps, 'rotation_save_failed')
      return { ok: false, code: 'needs_reauth' }
    }
    if (saved !== 'saved') return { ok: false, code: 'temporary' }
  }

  const accessToken = typeof body.access_token === 'string' ? body.access_token : ''
  // Rotation の応答には instance_url が無いことがある（SF 公式の例）。無ければ行に保存済みのものを使う
  const instanceUrl =
    body.instance_url === undefined
      ? row.instanceUrl
      : typeof body.instance_url === 'string'
        ? parseInstanceUrl(body.instance_url)
        : null
  if (!accessToken || !instanceUrl) return { ok: false, code: 'temporary' }
  return { ok: true, accessToken, instanceUrl }
}

/**
 * 差し替えを保存する。失敗・0 件なら 1 回だけやり直す。それでもだめなら、読み直さず先に needs_reauth を書き込みとして当てる。
 * 読み直してから書くと、読み直しのあとにコミットされる遅れた差し替えを取りこぼす。先に行を締めれば、
 * 遅れて届く差し替えは借りの持ち主（締めるときに外す）の条件で必ず 0 件になる。
 * saved: 保存できた（応答が失われただけで保存済みのときも含む）
 * reauth: 行を needs_reauth（rotation_save_failed）に締め、受け取ったトークンを revoke した
 * discarded: 締められず、読み直すと自分の暗号文が無い（行が消えた・つなぎ直された）。受け取ったトークンを revoke した
 * unknown: 書き込みや読み直しが失敗し、保存の有無が分からない（取り消さない。印が残るので、次の更新は送られない）
 */
async function replaceRotatedToken(
  repo: SfConnRepo,
  row: SfConnRow,
  owner: string,
  rotated: string,
  deps: SfDeps,
): Promise<'saved' | 'unknown' | 'reauth' | 'discarded'> {
  const key = keyOf(row)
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
  // 古いトークンはもう使えない。持ち主で絞らずに先に締める
  try {
    const r = await repo.markNeedsReauth(key, null, 'rotation_save_failed')
    if (r.error) return 'unknown'
    if (r.count === 1) {
      await revokeSfToken(row.loginHost, rotated, deps)
      return 'reauth'
    }
  } catch {
    return 'unknown'
  }
  // 締められなかった。差し替えが先にコミットされたか、行が変わっている
  let now: SfConnRow | null
  try {
    now = await repo.read(row.spaceId)
  } catch {
    return 'unknown'
  }
  if (now && enc && now.refreshTokenEncrypted === enc) return 'saved'
  await revokeSfToken(row.loginHost, rotated, deps)
  return 'discarded'
}

// ---------------------------------------------------------------------------
// DB（service role）
// ---------------------------------------------------------------------------

const COLS =
  'conn_id, space_id, org_id, sf_org_id, sf_user_id, instance_url, login_host, refresh_token_encrypted, status, last_error_code, connected_by, token_version, updated_at'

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
  updated_at: string | null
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
    needsReauthAt: r.status === 'needs_reauth' ? r.updated_at : null,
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
        .update({
          ...toDb(fields),
          token_version: key.version + 1,
          refresh_lock_until: null,
          refresh_lock_owner: null,
          refresh_sent_at: null,
        })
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
      let q = t()
        .update({
          status: 'needs_reauth',
          last_error_code: code,
          refresh_lock_until: null,
          refresh_lock_owner: null,
          refresh_sent_at: null,
        })
        .eq('space_id', key.spaceId)
        .eq('conn_id', key.connId)
        .eq('status', 'active')
        .eq('token_version', key.version)
      if (owner !== null) q = q.eq('refresh_lock_owner', owner)
      const { data, error } = await q.select('space_id')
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
    async beginRefresh(key, owner) {
      // 印は DB の now() で付ける。借りが有効・印が無い・持ち主が合うときだけ true。service role だけが実行できる関数
      const { data, error } = await db.rpc('crm_sf_begin_refresh', {
        p_space: key.spaceId,
        p_conn: key.connId,
        p_version: key.version,
        p_owner: owner,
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
          refresh_sent_at: null,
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
        .update({ refresh_lock_until: null, refresh_lock_owner: null, refresh_sent_at: null })
        .eq('space_id', key.spaceId)
        .eq('conn_id', key.connId)
        .eq('token_version', key.version)
        .eq('refresh_lock_owner', owner)
        .select('space_id')
      return { count: data?.length ?? 0, error: errCode(error) }
    },
  }
}
