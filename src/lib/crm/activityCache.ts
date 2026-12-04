/**
 * 商談・取引先・責任者を消す・付け替えたとき、手元の活動の一覧（react-query のキャッシュ）を DB の連鎖に合わせる。
 *
 * DB は、商談・取引先を消すと活動も消し、責任者を消すと活動の責任者だけ外し、
 * 取引先を付け替えると活動の取引先（派生列）を直す。画面は 10,000 件を取り直さず、手元の一覧を同じように直す。
 * 活動の一覧をまだ読んでいないとき（キャッシュが無いとき）は何もしない。
 */
import type { QueryClient } from '@tanstack/react-query'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmActivity } from '@/types/database'

function patch(qc: QueryClient, spaceId: string, updater: (rows: CrmActivity[]) => CrmActivity[]): void {
  qc.setQueryData<CrmActivity[]>(crmQueryKeys.activities(spaceId), (old) => (old ? updater(old) : old))
}

/** 商談を消したあと: その商談の活動を手元から消す */
export function syncActivitiesAfterOpportunityDelete(qc: QueryClient, spaceId: string, opportunityId: string): void {
  patch(qc, spaceId, (rows) => rows.filter((r) => r.what_opportunity_id !== opportunityId))
}

/** 取引先を消したあと: 取引先・その商談・その責任者につく活動（account_id が同じもの）を手元から消す */
export function syncActivitiesAfterAccountDelete(qc: QueryClient, spaceId: string, accountId: string): void {
  patch(qc, spaceId, (rows) => rows.filter((r) => r.account_id !== accountId && r.what_account_id !== accountId))
}

/** 責任者を消したあと: 活動は残し、責任者だけ外す（取引先はそのまま） */
export function syncActivitiesAfterContactDelete(qc: QueryClient, spaceId: string, contactId: string): void {
  patch(qc, spaceId, (rows) => rows.map((r) => (r.who_contact_id === contactId ? { ...r, who_contact_id: null } : r)))
}

/**
 * 商談・責任者の取引先を付け替えたあと: ぶら下がる活動の取引先を直す。
 * 責任者は、取引先も商談も付いていない活動だけ（付いていれば、そちらが優先される）。
 */
export function syncActivitiesAfterAccountMove(
  qc: QueryClient,
  spaceId: string,
  target: { opportunityId: string } | { contactId: string },
  accountId: string | null
): void {
  patch(qc, spaceId, (rows) =>
    rows.map((r) => {
      if ('opportunityId' in target) {
        return r.what_opportunity_id === target.opportunityId && r.what_account_id == null ? { ...r, account_id: accountId } : r
      }
      return r.who_contact_id === target.contactId && r.what_account_id == null && r.what_opportunity_id == null
        ? { ...r, account_id: accountId }
        : r
    })
  )
}
