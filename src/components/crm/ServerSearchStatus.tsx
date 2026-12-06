import { CRM_SEARCH_LIMIT } from '@/lib/crm/serverSearch'

interface ServerSearchStatusProps {
  /** サーバーの結果を待っている（打ってから送るまでの間も含む） */
  searching: boolean
  /** 該当が 200 件を超えて出しきれていない（前の検索語の結果を出している間は false にして渡す） */
  hasMore: boolean
}

/**
 * 読み込みの上限を超えた space で、サーバー検索をしている間だけ一覧の上に出す小さな表示。
 * 取引先・責任者・リード・商談の一覧で共通。
 */
export function ServerSearchStatus({ searching, hasMore }: ServerSearchStatusProps) {
  if (!searching && !hasMore) return null
  return (
    <div className="px-4 py-1 border-b border-gray-100 text-xs text-gray-500">
      {searching && <p data-testid="crm-server-searching">サーバーで検索しています</p>}
      {hasMore && (
        <p data-testid="crm-server-search-has-more">
          該当が多いため先頭 {CRM_SEARCH_LIMIT} 件を表示しています。検索語を足してください
        </p>
      )}
    </div>
  )
}
