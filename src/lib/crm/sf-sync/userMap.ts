/**
 * SF のユーザーと TaskApp のメンバーを、メールが同じ人どうしで自動で結ぶ（純粋関数）。
 *
 * - 大文字小文字を除いて同じメールが、SF 側にも TaskApp 側にもちょうど 1 人のときだけ結ぶ。
 *   どちらかに 2 人以上いたら結ばない（誤って別人の担当にしない）。
 * - 返すのは「SF ユーザー ID（18 桁）→ TaskApp のユーザー id」と件数だけ。メールは返さない・ログに出さない。
 * - 予行では結果をメモリに持つだけで、保存しない（確定は 21b）。
 */
import { normalizeSfId } from '@/lib/crm/sf/loginHost'

export type SfUser = { id: string; email: string | null }
export type MemberEmail = { userId: string; email: string | null }

export type UserMapResult = {
  map: Map<string, string>
  matched: number
  unmatchedSf: number
  unmatchedMembers: number
  ambiguous: number
}

const key = (email: string | null): string | null => {
  const k = email?.trim().toLowerCase()
  return k ? k : null
}

export function autoMapUsers(sfUsers: readonly SfUser[], members: readonly MemberEmail[]): UserMapResult {
  const sfByEmail = new Map<string, string[]>()
  let sfUsable = 0
  for (const u of sfUsers) {
    const id18 = normalizeSfId(u.id, '005')
    const k = key(u.email)
    if (!id18 || !k) continue
    sfUsable++
    const list = sfByEmail.get(k)
    if (list) list.push(id18)
    else sfByEmail.set(k, [id18])
  }
  const memberByEmail = new Map<string, string[]>()
  let memberUsable = 0
  for (const m of members) {
    const k = key(m.email)
    if (!k) continue
    memberUsable++
    const list = memberByEmail.get(k)
    if (list) list.push(m.userId)
    else memberByEmail.set(k, [m.userId])
  }

  const map = new Map<string, string>()
  let ambiguous = 0
  for (const [k, sfIds] of sfByEmail) {
    const userIds = memberByEmail.get(k)
    if (!userIds) continue
    if (sfIds.length === 1 && userIds.length === 1) map.set(sfIds[0], userIds[0])
    else ambiguous++
  }
  const matched = map.size
  return { map, matched, unmatchedSf: sfUsable - matched, unmatchedMembers: memberUsable - matched, ambiguous }
}
