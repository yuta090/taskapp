/**
 * 取引先・商談の一覧が、読み込みの上限に達したか（取得したときの事実）の印。
 *
 * 一覧のキャッシュ（crmQueryKeys.accounts / opportunities）は配列のまま変えず、印だけを別のキーに置く。
 * 配列の長さで決めると、ページ間の重複を除いた分だけ短くなり、境界の重複 1 件で上限に見えなくなるため
 * （未完了の ToDo は { rows, truncated } の形で持つ。こちらは配列を共有する画面が多いので形を変えない）。
 * 印が無いとき（印を足す前に保存されたキャッシュ）は、呼び出し側が配列の長さで決める（isTruncated）。
 * React・ブラウザに依存しない。
 */
import type { QueryClient } from '@tanstack/react-query'
import { crmQueryKeys } from '@/lib/crm/queryKeys'

export function recordAccountsTruncated(qc: QueryClient, spaceId: string, truncated: boolean): void {
  qc.setQueryData<boolean>(crmQueryKeys.accountsTruncated(spaceId), truncated)
}

export function recordOpportunitiesTruncated(qc: QueryClient, spaceId: string, truncated: boolean): void {
  qc.setQueryData<boolean>(crmQueryKeys.opportunitiesTruncated(spaceId), truncated)
}

/** 取得時の印があればそれを、無ければ（古いキャッシュ）配列の長さが上限に達しているかで決める */
export function isTruncated(flag: boolean | undefined, length: number, max: number): boolean {
  return flag ?? length >= max
}
