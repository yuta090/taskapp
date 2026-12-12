/**
 * Salesforce REST の読み取り（describe・queryAll・count）。書き込みはしない。
 *
 * - 接続先は `parseInstanceUrl` で SF のホストの形を確かめてから使う（トークンを他所へ送らない）。
 * - 3xx は追わない（redirect: 'manual'）。時間切れ・キャッシュ無し。
 * - SOQL は、API 名の形（英数字と _）と確かめた名前だけで組む。値の埋め込みは、同期の読み取りの 2 つだけ
 *   （カーソルの日時 = SF が返した形を通ったもの・ID = 15 / 18 桁の英数字）。
 * - トークンはヘッダーにだけ入れ、URL・エラー文・ログに出さない。
 */
import { parseInstanceUrl } from '@/lib/crm/sf/loginHost'
import type { DescribeField, PicklistValue } from './fields'

export const SF_API_VERSION = 'v62.0'
const TIMEOUT_MS = 20_000
const MAX_PAGES = 5
const MAX_LIMIT = 2000
const API_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,79}$/

export type SfRestErrorCode =
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'server'
  | 'redirect'
  | 'timeout'
  | 'network'
  | 'bad_response'

export class SfRestError extends Error {
  readonly code: SfRestErrorCode
  readonly status?: number
  constructor(code: SfRestErrorCode, status?: number) {
    super(`sf_rest_${code}`)
    this.name = 'SfRestError'
    this.code = code
    this.status = status
  }
}

export type SfRestDeps = { fetch: typeof fetch; timeoutMs?: number }
export type SfRestConn = { instanceUrl: string; accessToken: string }
export type SfRecord = Record<string, unknown> & { Id?: unknown }

function baseOf(conn: SfRestConn): string {
  const base = parseInstanceUrl(conn.instanceUrl)
  if (!base) throw new SfRestError('bad_response')
  return base
}

function assertApiName(name: string): void {
  if (!API_NAME_RE.test(name)) throw new SfRestError('bad_response')
}

async function getJson(deps: SfRestDeps, conn: SfRestConn, base: string, pathAndQuery: string): Promise<Record<string, unknown>> {
  let res: Response
  try {
    res = await deps.fetch(`${base}${pathAndQuery}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${conn.accessToken}`, accept: 'application/json' },
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS),
    })
  } catch (e) {
    const name = e instanceof Error ? e.name : ''
    throw new SfRestError(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network')
  }
  const s = res.status
  if (s >= 300 && s < 400) throw new SfRestError('redirect', s)
  if (s === 401) throw new SfRestError('unauthorized', s)
  if (s === 403) throw new SfRestError('forbidden', s)
  if (s === 429) throw new SfRestError('rate_limited', s)
  if (s >= 500) throw new SfRestError('server', s)
  if (s < 200 || s >= 300) throw new SfRestError('bad_response', s)
  try {
    const body: unknown = await res.json()
    if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>
  } catch {
    // 下で bad_response にする
  }
  throw new SfRestError('bad_response', s)
}

/** 選択肢。active（真偽）・value・label（文字列）が揃ったものだけ。形の違うものは捨てる */
function readPicklist(raw: unknown[]): PicklistValue[] {
  const out: PicklistValue[] = []
  for (const p of raw) {
    if (!p || typeof p !== 'object') continue
    const { active, value, label } = p as Record<string, unknown>
    if (typeof active === 'boolean' && typeof value === 'string' && typeof label === 'string') out.push({ active, value, label })
  }
  return out
}

export async function describeSobject(deps: SfRestDeps, conn: SfRestConn, sobject: string): Promise<DescribeField[]> {
  assertApiName(sobject)
  const body = await getJson(deps, conn, baseOf(conn), `/services/data/${SF_API_VERSION}/sobjects/${sobject}/describe`)
  const fields = Array.isArray(body.fields) ? body.fields : []
  const out: DescribeField[] = []
  for (const f of fields) {
    if (!f || typeof f !== 'object') continue
    const { name, label, type, picklistValues } = f as Record<string, unknown>
    if (typeof name === 'string' && typeof label === 'string' && typeof type === 'string' && API_NAME_RE.test(name)) {
      const field: DescribeField = { name, label, type }
      if (Array.isArray(picklistValues)) field.picklistValues = readPicklist(picklistValues)
      out.push(field)
    }
  }
  return out
}

/** 総数も明細も、削除済みを除く（同じ条件で数えるので、総数と読んだ行の対象が揃う） */
const NOT_DELETED = 'WHERE IsDeleted = false'

export async function countRecords(deps: SfRestDeps, conn: SfRestConn, sobject: string): Promise<number> {
  assertApiName(sobject)
  const q = encodeURIComponent(`SELECT COUNT() FROM ${sobject} ${NOT_DELETED}`)
  const body = await getJson(deps, conn, baseOf(conn), `/services/data/${SF_API_VERSION}/query?q=${q}`)
  if (typeof body.totalSize !== 'number' || !Number.isFinite(body.totalSize)) throw new SfRestError('bad_response')
  return body.totalSize
}

/** SELECT の項目の並び。名前は API 名の形だけ。必ず読む項目を先に置き、大文字小文字を除いた重複を落とす */
function selectList(required: readonly string[], fields: readonly string[]): string {
  const seen = new Set<string>()
  const list: string[] = []
  for (const name of [...required, ...fields]) {
    assertApiName(name)
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    list.push(key === 'id' ? 'Id' : name)
  }
  return list.join(', ')
}

const clampLimit = (n: number) => Math.min(MAX_LIMIT, Math.max(1, Math.floor(n)))

/** SOQL を組む。名前は API 名の形だけ。Id・IsDeleted・SystemModstamp は常に読み、IsDeleted = false で絞る */
export function buildSelectSoql(sobject: string, fields: readonly string[], opts: { limit: number }): string {
  assertApiName(sobject)
  const list = selectList(['Id', 'IsDeleted', 'SystemModstamp'], fields)
  return `SELECT ${list} FROM ${sobject} ${NOT_DELETED} ORDER BY SystemModstamp ASC, Id ASC LIMIT ${clampLimit(opts.limit)}`
}

/** 同期（書き込み）が必ず読む項目。Id・IsDeleted・SystemModstamp・CreatedDate */
const SYNC_REQUIRED = ['Id', 'IsDeleted', 'SystemModstamp', 'CreatedDate'] as const

/** SF が JSON で返す日時の形（2026-12-11T01:02:03.000+0000 / ...Z / +09:00）。SOQL に値を埋め込んでよいのは、この形を通ったものだけ */
const SF_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:?\d{2})$/

export function isSfDatetime(value: unknown): value is string {
  return typeof value === 'string' && SF_DATETIME_RE.test(value)
}

/** SOQL の日時リテラル・日時の比べ方に使う形にする。SF の値のまま使い、+0000 だけ +00:00 にする（Date は通さない） */
export function normalizeSfOffset(value: string): string {
  return value.replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
}

/** SOQL の Id に入れてよいのは、15 / 18 桁の英数字だけ */
const SOQL_ID_RE = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/
export const MAX_REREAD_IDS = 200

/**
 * 差分の読み取りの位置。「SystemModstamp|Id」（最後に読んだ行）。時刻だけの古い形も受ける。
 * Id まで持つのは、同じ時刻の行が 1 回の上限を超えても続きから読めるようにするため（時刻だけだと同じ行を読み続ける）
 */
export type SyncCursor = { modstamp: string; id: string | null }

export function parseSyncCursor(value: unknown): SyncCursor | null {
  if (typeof value !== 'string') return null
  const parts = value.split('|')
  if (parts.length === 1) return isSfDatetime(parts[0]) ? { modstamp: parts[0], id: null } : null
  if (parts.length !== 2 || !isSfDatetime(parts[0]) || !SOQL_ID_RE.test(parts[1])) return null
  return { modstamp: parts[0], id: parts[1] }
}

export function formatSyncCursor(modstamp: string, id: string): string {
  return `${modstamp}|${id}`
}

/**
 * 差分の SOQL。カーソルの行より後を SystemModstamp, Id 順に読む。カーソルが無ければ全件を同じ順で読む。
 * 時刻だけの古いカーソルは SystemModstamp >= カーソル で読む。
 * 削除済みも読む（queryAll で使う）。値の埋め込みはカーソルだけで、SF が返した日時と Id の形を通ったものに限る
 */
export function buildDeltaSoql(sobject: string, fields: readonly string[], opts: { cursor: string | null; limit: number }): string {
  assertApiName(sobject)
  const list = selectList(SYNC_REQUIRED, fields)
  let where = ''
  if (opts.cursor !== null) {
    const cur = parseSyncCursor(opts.cursor)
    if (cur === null) throw new SfRestError('bad_response')
    const at = normalizeSfOffset(cur.modstamp)
    where =
      cur.id === null
        ? ` WHERE SystemModstamp >= ${at}`
        : ` WHERE (SystemModstamp > ${at} OR (SystemModstamp = ${at} AND Id > '${cur.id}'))`
  }
  return `SELECT ${list} FROM ${sobject}${where} ORDER BY SystemModstamp ASC, Id ASC LIMIT ${clampLimit(opts.limit)}`
}

/** カーソルの手前の読み直し（SF 側でコミットが遅れ、カーソルより前の時刻で見えるようになった行を拾う）の、時間の幅と 1 回の上限行数 */
export const WINDOW_MS = 10 * 60 * 1000
export const MAX_WINDOW_ROWS = 200

/** SOQL の日時リテラル（UTC・Z つき）。toISOString() を使わず、UTC の各部分から組む */
function formatSoqlUtc(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}.${pad(d.getUTCMilliseconds(), 3)}Z`
}

/**
 * カーソルの手前を読み直す SOQL。カーソルの時刻の WINDOW_MS 前から、カーソルの時刻まで（新しい方から、上限 MAX_WINDOW_ROWS 行）。
 * カーソルの検査は buildDeltaSoql と同じ（形の合わないカーソルは埋め込まず投げる）。カーソルそのものは動かさない
 */
export function buildWindowSoql(sobject: string, fields: readonly string[], opts: { cursor: string; limit: number }): string {
  assertApiName(sobject)
  const list = selectList(SYNC_REQUIRED, fields)
  const cur = parseSyncCursor(opts.cursor)
  if (cur === null) throw new SfRestError('bad_response')
  const at = normalizeSfOffset(cur.modstamp)
  const atMs = Date.parse(at)
  if (!Number.isFinite(atMs)) throw new SfRestError('bad_response')
  const limit = Math.min(MAX_WINDOW_ROWS, clampLimit(opts.limit))
  return `SELECT ${list} FROM ${sobject} WHERE SystemModstamp >= ${formatSoqlUtc(atMs - WINDOW_MS)} AND SystemModstamp <= ${at} ORDER BY SystemModstamp DESC, Id DESC LIMIT ${limit}`
}

/** ID 指定の読み直し。Id は 15 / 18 桁の英数字だけ、1〜200 件 */
export function buildByIdsSoql(sobject: string, fields: readonly string[], ids: readonly string[]): string {
  assertApiName(sobject)
  const list = selectList(SYNC_REQUIRED, fields)
  if (ids.length < 1 || ids.length > MAX_REREAD_IDS) throw new SfRestError('bad_response')
  for (const id of ids) if (typeof id !== 'string' || !SOQL_ID_RE.test(id)) throw new SfRestError('bad_response')
  return `SELECT ${list} FROM ${sobject} WHERE Id IN (${ids.map((id) => `'${id}'`).join(', ')})`
}

export type QueryResult = {
  records: SfRecord[]
  /** SF が答えた該当件数（上限で切る前） */
  totalSize: number
  /** 上限で切った（読めていない行がある） */
  truncated: boolean
}

/** queryAll を読む。続きの URL は SF のパスだけをたどり、上限で止める */
async function readQueryAll(deps: SfRestDeps, conn: SfRestConn, soql: string, limit: number): Promise<QueryResult> {
  const base = baseOf(conn)
  let path = `/services/data/${SF_API_VERSION}/queryAll?q=${encodeURIComponent(soql)}`
  const records: SfRecord[] = []
  let totalSize = 0
  let more = false
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = await getJson(deps, conn, base, path)
    if (typeof body.totalSize === 'number' && Number.isFinite(body.totalSize)) totalSize = body.totalSize
    const rows = Array.isArray(body.records) ? (body.records as SfRecord[]) : []
    for (const r of rows) {
      if (records.length >= limit) break
      if (r && typeof r === 'object') records.push(r)
    }
    const next = body.nextRecordsUrl
    const hasNext = body.done === false && typeof next === 'string'
    if (!hasNext) {
      more = false
      break
    }
    if (!next.startsWith('/services/data/') || next.includes('//') || next.includes('..')) throw new SfRestError('bad_response')
    if (records.length >= limit) {
      more = true
      break
    }
    path = next
    more = true
  }
  return { records, totalSize, truncated: more || totalSize > records.length }
}

/** 削除済みを除いて読む（WHERE IsDeleted = false。queryAll の口を使うが、削除の取り込みは同期の読み取り queryDelta がする） */
export async function queryRecords(
  deps: SfRestDeps,
  conn: SfRestConn,
  args: { sobject: string; fields: readonly string[]; limit: number },
): Promise<QueryResult> {
  const limit = clampLimit(args.limit)
  return readQueryAll(deps, conn, buildSelectSoql(args.sobject, args.fields, { limit }), limit)
}

/** カーソル以降の差分を読む（削除済みも含む。queryAll）。カーソルが無ければ全件を SystemModstamp 順に読む */
export async function queryDelta(
  deps: SfRestDeps,
  conn: SfRestConn,
  args: { sobject: string; fields: readonly string[]; cursor: string | null; limit: number },
): Promise<QueryResult> {
  const limit = clampLimit(args.limit)
  return readQueryAll(deps, conn, buildDeltaSoql(args.sobject, args.fields, { cursor: args.cursor, limit }), limit)
}

/** カーソルの手前の窓を読み直す（削除済みも含む。queryAll）。上限は MAX_WINDOW_ROWS 行 */
export async function queryWindow(
  deps: SfRestDeps,
  conn: SfRestConn,
  args: { sobject: string; fields: readonly string[]; cursor: string; limit: number },
): Promise<QueryResult> {
  const limit = Math.min(MAX_WINDOW_ROWS, clampLimit(args.limit))
  return readQueryAll(deps, conn, buildWindowSoql(args.sobject, args.fields, { cursor: args.cursor, limit }), limit)
}

/** ID 指定で読み直す（削除済みも含む。queryAll）。0 件なら SF を呼ばない */
export async function queryByIds(
  deps: SfRestDeps,
  conn: SfRestConn,
  args: { sobject: string; fields: readonly string[]; ids: readonly string[] },
): Promise<{ records: SfRecord[] }> {
  if (args.ids.length === 0) return { records: [] }
  const soql = buildByIdsSoql(args.sobject, args.fields, args.ids)
  const out = await readQueryAll(deps, conn, soql, MAX_REREAD_IDS)
  return { records: out.records }
}

export type SfUserRow = { id: string; email: string | null }

/** 有効なユーザーの ID とメール（担当者の自動対応に使う）。User には IsDeleted が無いので通常の query を使う */
export async function queryActiveUsers(deps: SfRestDeps, conn: SfRestConn, limit = MAX_LIMIT): Promise<SfUserRow[]> {
  const base = baseOf(conn)
  const n = Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)))
  const soql = `SELECT Id, Email FROM User WHERE IsActive = true ORDER BY Id ASC LIMIT ${n}`
  const body = await getJson(deps, conn, base, `/services/data/${SF_API_VERSION}/query?q=${encodeURIComponent(soql)}`)
  const rows = Array.isArray(body.records) ? (body.records as SfRecord[]) : []
  const out: SfUserRow[] = []
  for (const r of rows) {
    if (typeof r?.Id !== 'string') continue
    out.push({ id: r.Id, email: typeof r.Email === 'string' ? r.Email : null })
  }
  return out
}
