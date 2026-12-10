/**
 * Salesforce REST の読み取り（describe・queryAll・count）。書き込みはしない。
 *
 * - 接続先は `parseInstanceUrl` で SF のホストの形を確かめてから使う（トークンを他所へ送らない）。
 * - 3xx は追わない（redirect: 'manual'）。時間切れ・キャッシュ無し。
 * - SOQL は、API 名の形（英数字と _）と確かめた名前だけで組む。値の埋め込みはしない。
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

/** SOQL を組む。名前は API 名の形だけ。Id・IsDeleted・SystemModstamp は常に読み、IsDeleted = false で絞る */
export function buildSelectSoql(sobject: string, fields: readonly string[], opts: { limit: number }): string {
  assertApiName(sobject)
  const seen = new Set<string>()
  const list: string[] = []
  for (const name of ['Id', 'IsDeleted', 'SystemModstamp', ...fields]) {
    assertApiName(name)
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    list.push(key === 'id' ? 'Id' : name)
  }
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(opts.limit)))
  return `SELECT ${list.join(', ')} FROM ${sobject} ${NOT_DELETED} ORDER BY SystemModstamp ASC, Id ASC LIMIT ${limit}`
}

export type QueryResult = {
  records: SfRecord[]
  /** SF が答えた該当件数（上限で切る前） */
  totalSize: number
  /** 上限で切った（読めていない行がある） */
  truncated: boolean
}

/** 削除済みを除いて読む（WHERE IsDeleted = false。queryAll の口を使うが、削除の取り込みは 21b）。続きの URL は SF のパスだけをたどり、上限で止める */
export async function queryRecords(
  deps: SfRestDeps,
  conn: SfRestConn,
  args: { sobject: string; fields: readonly string[]; limit: number },
): Promise<QueryResult> {
  const base = baseOf(conn)
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(args.limit)))
  const soql = buildSelectSoql(args.sobject, args.fields, { limit })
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
