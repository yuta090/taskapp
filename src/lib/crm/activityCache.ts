/**
 * 商談・取引先・責任者を消す・付け替えたとき、手元の活動の一覧（react-query のキャッシュ）を DB の連鎖に合わせる。
 *
 * DB は、商談・取引先を消すと活動も消し、責任者を消すと活動の責任者だけ外し、
 * 取引先を付け替えると活動の取引先（派生列）を直す。画面は 10,000 件を取り直さず、手元の一覧（全件と未完了の 2 つ）を同じように直す。
 * 活動の一覧をまだ読んでいないとき（キャッシュが無いとき）は何もしない。
 */
import type { QueryClient } from '@tanstack/react-query'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import type { CrmActivity } from '@/types/database'

/**
 * 未完了の一覧のクエリのデータ。上限（10,000 件）で切れたかどうかは、取得したときの事実なので件数から決めず、
 * 一緒に持つ（楽観更新で件数が減っても変えない。取り直したときだけ更新される）
 */
export interface OpenActivitiesData {
  rows: CrmActivity[]
  truncated: boolean
}

/** 全件と未完了の一覧（どちらも同じ連鎖を受ける）。読んでいない一覧は作らない */
function patch(qc: QueryClient, spaceId: string, updater: (rows: CrmActivity[]) => CrmActivity[]): void {
  qc.setQueryData<CrmActivity[]>(crmQueryKeys.activities(spaceId), (old) => (old ? updater(old) : old))
  qc.setQueryData<OpenActivitiesData>(crmQueryKeys.openActivities(spaceId), (old) =>
    old ? { ...old, rows: updater(old.rows) } : old
  )
}

/** 商談を消したあと: その商談の活動を手元から消す */
export function syncActivitiesAfterOpportunityDelete(qc: QueryClient, spaceId: string, opportunityId: string): void {
  patch(qc, spaceId, (rows) => rows.filter((r) => r.what_opportunity_id !== opportunityId))
}

/**
 * 取引先を消したあと: 取引先・その商談・その責任者につく活動（account_id が同じもの）を手元から消す。
 * DB は取引先の責任者も一緒に消す（活動の責任者は外れるだけ）ので、残る活動の責任者も外す
 * （取引先を外した商談の ToDo は、責任者の取引先を消しても残る）。
 * contactIds は消えた責任者の id。責任者の一覧を読んでいなくて分からないときは undefined を渡す
 * （活動の一覧を取り直す印を付ける）
 */
export function syncActivitiesAfterAccountDelete(
  qc: QueryClient,
  spaceId: string,
  accountId: string,
  contactIds?: readonly string[]
): void {
  const gone = new Set(contactIds ?? [])
  patch(qc, spaceId, (rows) =>
    rows
      .filter((r) => r.account_id !== accountId && r.what_account_id !== accountId)
      .map((r) => (r.who_contact_id != null && gone.has(r.who_contact_id) ? { ...r, who_contact_id: null } : r))
  )
  if (contactIds === undefined) {
    void qc.invalidateQueries({ queryKey: crmQueryKeys.activities(spaceId) })
    void qc.invalidateQueries({ queryKey: crmQueryKeys.openActivities(spaceId) })
  }
}

/** 責任者を消したあと: 活動は残し、責任者だけ外す（取引先はそのまま） */
export function syncActivitiesAfterContactDelete(qc: QueryClient, spaceId: string, contactId: string): void {
  patch(qc, spaceId, (rows) => rows.map((r) => (r.who_contact_id === contactId ? { ...r, who_contact_id: null } : r)))
}

/**
 * 商談・責任者の取引先を付け替えたあと: ぶら下がる活動の取引先を直す。
 * 商談が付いている活動は商談の取引先だけを見る（空なら空）。責任者の取引先は、取引先も商談も付いていない活動だけ
 * （DB の crm_activity_account と同じ）。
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
