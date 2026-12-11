/**
 * 取引先・商談・リード・活動の一覧が、読み込みの上限に達したか（取得したときの事実）の印。
 *
 * 一覧のキャッシュ（crmQueryKeys.accounts / opportunities / leads / activities）は配列のまま変えない。印は配列そのものをキーにした
 * WeakMap に持つ（取得の関数が返した配列に付ける）。配列の長さで決めると、ページ間の重複を除いた分だけ短くなり、
 * 境界の重複 1 件で上限に見えなくなるため（未完了の ToDo は { rows, truncated } の形で持つ。こちらは配列を共有する
 * 画面が多いので形を変えない）。
 * - 印を別のキーに置くと、取り消された取得が遅れて終わったとき、採用されない配列の印だけが残る。配列に付ければ、
 *   画面に届くのは採用された配列だけなので、取り消された分は自然に無視される
 * - TanStack Query は、前回と同じ中身なら前回の配列を使い回し、違えば配列をコピーする。そのまま通すと印が消えるので、
 *   これらの一覧の useQuery には structuralSharing: shareTruncatedMark を付けて、使われる配列に印を引き継ぐ
 * - 印が無い配列（IndexedDB から復元したもの・印を足す前の値）は、配列の長さが上限に達しているかで決める
 * React・ブラウザに依存しない。
 */
import { replaceEqualDeep } from '@tanstack/react-query'

const truncatedLists = new WeakMap<object, boolean>()

/** 取得した配列に「上限に達した（続きがありうる）か」を付けて、そのまま返す */
export function markTruncated<T extends readonly unknown[]>(list: T, truncated: boolean): T {
  truncatedLists.set(list, truncated)
  return list
}

/** 上限（max 件）に達した一覧か。印があればそれを、無ければ配列の長さで決める */
export function isListTruncated(list: readonly unknown[] | undefined, max: number): boolean {
  if (!list) return false
  return truncatedLists.get(list) ?? list.length >= max
}

/**
 * useQuery の structuralSharing に渡す。既定の共有（replaceEqualDeep）の結果の配列へ、取得した配列の印を引き継ぐ。
 * 取得した配列に印が無いとき（画面での書き換え）は、直前の配列の印を引き継ぐ。行が同じで印だけ変わるときは、使い回さず新しい配列を返す
 */
export function shareTruncatedMark(oldData: unknown, newData: unknown): unknown {
  const base = replaceEqualDeep(oldData, newData)
  if (Array.isArray(base) && Array.isArray(newData)) {
    const oldFlag = Array.isArray(oldData) ? truncatedLists.get(oldData) : undefined
    const flag = truncatedLists.get(newData) ?? oldFlag
    // 行が同じで前回の配列が使い回されるときに、印だけが変わるなら、新しい配列にする（同じ参照のままだと、
    // 参照の変化で更新を知る画面（useQueries の combine など）に、印の変化が届かない）
    const shared: unknown[] = base === oldData && flag !== undefined && flag !== oldFlag ? [...base] : base
    if (flag !== undefined) truncatedLists.set(shared, flag)
    return shared
  }
  return base
}
