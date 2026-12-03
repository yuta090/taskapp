'use client'

import { useContext, useMemo } from 'react'
import { ActiveOrgContext } from '@/lib/org/ActiveOrgProvider'
import { useCurrentUser } from '@/lib/hooks/useCurrentUser'
import { useSpaceMembers } from '@/lib/hooks/useSpaceMembers'
import { canManageCrm, isCrmEnabledForOrg } from '@/lib/crm/access'

/**
 * 営業機能の画面の出し分けに使う「許可リストの組織か」「チェックを付けられる人か」。
 * 本体の判定は DB（app_can_manage_crm）。ここは画面を出すか隠すかだけで、分からないうちは隠す側に倒す。
 * 組織の役割は ActiveOrgContext、space の役割は space のメンバー一覧（設定画面がすでに取っている共有キャッシュ）から引く。
 */
export function useCrmPermissions(orgId: string | null, spaceId: string | null) {
  const { orgs } = useContext(ActiveOrgContext)
  const { user } = useCurrentUser()
  const { members } = useSpaceMembers(spaceId)

  const enabledForOrg = isCrmEnabledForOrg(orgId)

  const orgRole = useMemo(() => orgs.find((o) => o.orgId === orgId)?.role ?? null, [orgs, orgId])
  const spaceRole = useMemo(
    () => (user ? (members.find((m) => m.id === user.id)?.role ?? null) : null),
    [members, user]
  )

  return {
    enabledForOrg,
    /** チェックを付けられる人（許可リストの組織のときだけ true） */
    canManage: enabledForOrg && canManageCrm(orgRole, spaceRole),
    meId: user?.id ?? null,
  }
}
