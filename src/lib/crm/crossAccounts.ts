/**
 * プロジェクトをまたいで顧客を見る（PR18）。space ごとの取引先を「会社」1 行にまとめる純粋関数。
 * 渡されるのは、その人の RLS を通って手元に届いた行だけ。ここでは新しく何も取りに行かない
 * （読めない space の行・件数を、この関数が知る手段は無い）。React・ブラウザに依存しない。
 */
import { companyKey, normalizeCompanyName } from '@/lib/crm/companyKey'

/** 名前も法人番号も空の取引先の表示名 */
export const NO_NAME_LABEL = '（名前なし）'

export interface CrossSpaceAccounts {
  spaceId: string
  spaceName: string
  accounts: ReadonlyArray<{ id: string; name: string | null; corporate_number: string | null; archived_at: string | null }>
}

/** 会社の中の、プロジェクトごとの取引先 1 つ */
export interface CrossAccountEntry {
  spaceId: string
  spaceName: string
  accountId: string
  name: string
  archived: boolean
}

export interface CrossCompany {
  key: string
  /** 代表の取引先名（アーカイブしていない最初の取引先） */
  name: string
  /** corporate = 法人番号で寄せた / name = 名前だけで寄せた */
  by: 'corporate' | 'name'
  entries: CrossAccountEntry[]
  /** 名前で寄せて 2 つ以上の取引先がある（別の会社が同名のことがある）。「名前が同じ」と出す */
  sameNameWarning: boolean
}

const collator = new Intl.Collator('ja')
const compareJa = (a: string, b: string): number => collator.compare(a, b)

export function groupCompanies(spaces: readonly CrossSpaceAccounts[]): CrossCompany[] {
  const byKey = new Map<string, { by: 'corporate' | 'name'; entries: CrossAccountEntry[] }>()

  for (const space of spaces) {
    for (const account of space.accounts) {
      const found = companyKey({ name: account.name, corporate_number: account.corporate_number })
      // 名前も法人番号も空のときは、寄せようがないので 1 社 1 行（id を鍵にする）
      const key = found?.key ?? `id:${account.id}`
      const entry: CrossAccountEntry = {
        spaceId: space.spaceId,
        spaceName: space.spaceName,
        accountId: account.id,
        name: (account.name ?? '').trim(),
        archived: account.archived_at != null,
      }
      const group = byKey.get(key)
      if (group) group.entries.push(entry)
      else byKey.set(key, { by: found?.by ?? 'name', entries: [entry] })
    }
  }

  const companies: CrossCompany[] = []
  for (const [key, group] of byKey) {
    const entries = [...group.entries].sort((a, b) => compareJa(a.spaceName, b.spaceName))
    const representative = group.entries.find((e) => !e.archived && e.name) ?? group.entries.find((e) => e.name)
    companies.push({
      key,
      name: representative?.name || NO_NAME_LABEL,
      by: group.by,
      entries,
      sameNameWarning: group.by === 'name' && !key.startsWith('id:') && entries.length >= 2,
    })
  }
  return companies.sort((a, b) => compareJa(a.name, b.name) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

/** 会社名での手元の絞り込み。全角半角・法人格・大文字小文字をそろえて、どの取引先名にも含まれなければ外す */
export function filterCompanies(companies: CrossCompany[], query: string): CrossCompany[] {
  const q = normalizeCompanyName(query)
  if (!q) return companies
  return companies.filter((c) => c.entries.some((e) => normalizeCompanyName(e.name).includes(q)))
}

/** その取引先の、未完了の商談 */
export function pickOpenOpportunities<T extends { account_id: string | null; is_closed: boolean }>(
  rows: readonly T[],
  accountId: string
): T[] {
  return rows.filter((o) => o.account_id === accountId && !o.is_closed)
}

/** その取引先の、期日が最も早い未完了の ToDo 1 件（期日なしは最後）。無ければ null */
export function pickNextTodo<T extends { id: string; account_id: string | null; activity_date: string | null; is_closed: boolean }>(
  rows: readonly T[],
  accountId: string
): T | null {
  let best: T | null = null
  for (const row of rows) {
    if (row.account_id !== accountId || row.is_closed) continue
    if (!best) {
      best = row
      continue
    }
    const a = row.activity_date
    const b = best.activity_date
    if (a !== b && (b == null || (a != null && a < b))) best = row
    else if (a === b && row.id < best.id) best = row
  }
  return best
}
