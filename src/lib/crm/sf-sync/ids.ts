/**
 * Salesforce の ID と、TaskApp の行（sf_id）の照合（純粋関数）。
 *
 * 裁定: .claude/handoffs/crm/pr21-sf-import-decision.md の 3
 * - 照合は「18 桁一致」か「先頭 15 桁一致」。大文字小文字を区別する（15 桁を 18 桁にそろえてから比べる）。
 * - 15 桁と 18 桁の 2 行（同じ 18 桁の 2 行も）が同じ SF の行に当たるときは結ばず「写せない」。
 * - ID の形でない値・接頭辞が合わない値（取引先 001・責任者 003）・末尾 3 文字が合わない 18 桁は照合に使わない。
 * - links のある行は links の側で結ぶ。links が無く sf_id だけがある行（CSV で入れた行）は csv: true で返す。
 *   21a には links の表が無いので、呼び出し側は空の Set を渡す（全部 CSV で入れた行として数える）。
 */
import { normalizeSfId } from '@/lib/crm/sf/loginHost'

export type SyncObject = 'Account' | 'Contact'
export const SYNC_OBJECTS: readonly SyncObject[] = ['Account', 'Contact']

export const SF_ID_PREFIX: Readonly<Record<SyncObject, string>> = {
  Account: '001',
  Contact: '003',
}

/** そのオブジェクトの ID として正しければ 18 桁にして返す。正しくなければ null */
export function normalizeObjectSfId(sobject: SyncObject, id: unknown): string | null {
  if (typeof id !== 'string') return null
  return normalizeSfId(id, SF_ID_PREFIX[sobject])
}

export type LocalIdRow = { localId: string; sfId: string | null }

export type MatchResult =
  | { kind: 'none' }
  | { kind: 'matched'; localId: string; csv: boolean }
  /** 同じ SF の行に TaskApp の複数行が当たる（15 桁と 18 桁の 2 行を含む）。結ばない */
  | { kind: 'ambiguous'; localIds: string[] }
  /** SF 側の ID が壊れている（形・接頭辞・末尾 3 文字） */
  | { kind: 'invalid' }

export function buildMatcher(
  sobject: SyncObject,
  localRows: readonly LocalIdRow[],
  linkedLocalIds: ReadonlySet<string>,
): (sfId: string) => MatchResult {
  const index = new Map<string, string[]>()
  for (const row of localRows) {
    const id18 = normalizeObjectSfId(sobject, row.sfId)
    if (!id18) continue
    const list = index.get(id18)
    if (list) list.push(row.localId)
    else index.set(id18, [row.localId])
  }
  return (sfId) => {
    const id18 = normalizeObjectSfId(sobject, sfId)
    if (!id18) return { kind: 'invalid' }
    const list = index.get(id18)
    if (!list || list.length === 0) return { kind: 'none' }
    if (list.length > 1) return { kind: 'ambiguous', localIds: [...list] }
    return { kind: 'matched', localId: list[0], csv: !linkedLocalIds.has(list[0]) }
  }
}
