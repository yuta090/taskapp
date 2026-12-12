/**
 * 同期の設定の指紋（純粋関数）。
 *
 * 裁定: .claude/handoffs/crm/pr21-sf-import-decision.md の 6
 * - 正規化した JSON（キーを並べ替える）の sha256。
 * - 入れる: 指紋の版・sf_org_id・向き・対象オブジェクト・項目の対応（カスタム含む）・選択肢の対応・「TaskApp に足す」・残す側。
 * - 入れない: 間隔・カーソル・状態・ユーザーの対応。受け取る型にこれらを持たせず、余計な項目は読まない。
 * 21a では選択肢の対応と「TaskApp に足す」の表が無いので、空のまま入れる（21c で中身が入っても形が変わらない）。
 * 21b（版 2）: 予行が解決した対応表（resolved_map。書き込む列・カスタム項目の定義 id と型・参照・SF の項目名）も入れる。
 */
import { createHash } from 'node:crypto'
import type { SyncObject } from './ids'

/** 指紋の作り方を変えたら上げる。上がると全 space の確定が外れる */
export const FINGERPRINT_VERSION = 2

export type FingerprintInput = {
  version?: number
  sfOrgId: string
  direction: 'import' | 'export' | 'both'
  objects: readonly SyncObject[]
  fieldMap: Partial<Record<SyncObject, readonly string[]>>
  /** { オブジェクト: { 項目: { TaskApp の値: SF の値 } } }（21c） */
  picklistMap?: Record<string, Record<string, Record<string, string>>>
  /** { オブジェクト: { 項目: [TaskApp に足す値] } }（21c） */
  addValues?: Record<string, Record<string, string[]>>
  conflictWinner: 'salesforce' | 'taskapp'
  /** 予行が解決した対応表（承認する対象。resolvedMap.ts の ResolvedMap） */
  resolvedMap?: unknown
}

/** キーを並べ替えた JSON 文字列（配列の並びは保つ） */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

const uniqueSorted = (list: readonly string[]) => [...new Set(list)].sort()

export function computeFingerprint(input: FingerprintInput): string {
  const objects = uniqueSorted(input.objects) as SyncObject[]
  const fieldMap: Record<string, string[]> = {}
  for (const obj of objects) fieldMap[obj] = uniqueSorted(input.fieldMap[obj] ?? [])
  const payload = {
    version: input.version ?? FINGERPRINT_VERSION,
    sfOrgId: input.sfOrgId,
    direction: input.direction,
    objects,
    fieldMap,
    picklistMap: input.picklistMap ?? {},
    addValues: input.addValues ?? {},
    conflictWinner: input.conflictWinner,
    resolvedMap: input.resolvedMap ?? {},
  }
  return createHash('sha256').update(canonicalJson(payload)).digest('hex')
}
