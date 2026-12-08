import { TASKS_PAGE_SIZE } from './queries'

/**
 * 1,000 件の上限を超える表を、キー（uuid など一意で並びが決まる列）のカーソルで全件読む。
 * オフセットだと、ページ間で先頭側の行が消えたとき後ろの行を取りこぼすため、前ページ末尾のキーを次の起点にする。
 * fetchPage は after が null なら先頭から、そうでなければ after より大きいキーの行を、キーの昇順で pageSize 件まで返す
 * （失敗したら throw する。途中までの結果は返さず、全体を失敗にする）。件数が pageSize 未満のページで読み終える
 */
export async function readAllByCursor<T>(
  fetchPage: (after: string | null) => PromiseLike<T[]>,
  cursorOf: (row: T) => string,
  pageSize: number = TASKS_PAGE_SIZE
): Promise<T[]> {
  const rows: T[] = []
  let cursor: string | null = null
  for (;;) {
    const page: T[] = await fetchPage(cursor)
    rows.push(...page)
    if (page.length < pageSize) return rows
    cursor = cursorOf(page[page.length - 1])
  }
}
