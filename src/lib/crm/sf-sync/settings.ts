/**
 * 同期設定の入力検査（ルートで使う）。規則は DB の rpc_crm_sf_save_settings と同じ（最後の砦は DB 側）。
 * 21a は「取り込みだけ」。向きに export・both は通さない。
 */
import { REQUIRED_FIELDS } from './fields'
import { SYNC_OBJECTS, type SyncObject } from './ids'

const API_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,79}$/
const MAX_FIELDS = 200

export type SyncSettingsInput = {
  direction: 'import'
  objects: SyncObject[]
  fieldMap: Partial<Record<SyncObject, string[]>>
  conflictWinner: 'salesforce' | 'taskapp'
}

export type ParseResult = { ok: true; value: SyncSettingsInput } | { ok: false; message: string }

const fail = (message: string): ParseResult => ({ ok: false, message })

export function parseSettingsInput(body: unknown): ParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return fail('本文が正しくありません')
  const b = body as Record<string, unknown>

  if (b.direction !== 'import') return fail('向きは「取り込みだけ」のみ選べます')

  const rawObjects = b.objects
  if (!Array.isArray(rawObjects) || rawObjects.length === 0) return fail('対象を 1 つ以上選んでください')
  const objects: SyncObject[] = []
  for (const o of rawObjects) {
    if (typeof o !== 'string' || !(SYNC_OBJECTS as readonly string[]).includes(o)) return fail('対象は取引先・責任者だけです')
    if (objects.includes(o as SyncObject)) return fail('対象が重複しています')
    objects.push(o as SyncObject)
  }

  const rawMap = b.fieldMap === undefined ? {} : b.fieldMap
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return fail('項目の対応が正しくありません')
  for (const key of Object.keys(rawMap)) {
    if (!(SYNC_OBJECTS as readonly string[]).includes(key)) return fail('項目の対応に使えない対象があります')
  }
  const fieldMap: Partial<Record<SyncObject, string[]>> = {}
  for (const obj of objects) {
    const list = (rawMap as Record<string, unknown>)[obj] ?? []
    if (!Array.isArray(list) || list.length > MAX_FIELDS) return fail('項目の数が正しくありません')
    const names: string[] = []
    for (const name of list) {
      if (typeof name !== 'string' || !API_NAME_RE.test(name)) return fail('項目名が正しくありません')
      if (!names.includes(name)) names.push(name)
    }
    for (const required of REQUIRED_FIELDS[obj]) if (!names.includes(required)) names.push(required)
    fieldMap[obj] = names
  }

  const winner = b.conflictWinner === undefined ? 'salesforce' : b.conflictWinner
  if (winner !== 'salesforce' && winner !== 'taskapp') return fail('残す側が正しくありません')

  return { ok: true, value: { direction: 'import', objects, fieldMap, conflictWinner: winner } }
}
