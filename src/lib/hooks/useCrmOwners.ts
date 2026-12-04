'use client'

import { useMemo } from 'react'
import { useCrmSpaceAccess } from '@/lib/hooks/useCrmAccess'
import { useSpaceMembers } from '@/lib/hooks/useSpaceMembers'
import { isInternalSpaceRole } from '@/lib/roles/spaceRoles'

export interface CrmOwnerOption {
  id: string
  name: string
}

/**
 * 担当にできる人 = 営業のチェックがあり、今も社内（admin / editor / viewer）の人（名前は space のメンバー一覧から）。
 * 相手先（client / vendor）になった人はチェックの行が残っていても外す（DB も担当にすると 22023 で断る）。
 * 取引先・責任者の一覧と Inspector が同じ名簿を使う。
 */
export function useCrmOwners({ spaceId, orgId, meId }: { spaceId: string; orgId: string; meId: string | null }) {
  const { rows: accessRows } = useCrmSpaceAccess({ spaceId, orgId, meId })
  const { members } = useSpaceMembers(spaceId)

  const owners = useMemo<CrmOwnerOption[]>(() => {
    const nameById = new Map(members.filter((m) => isInternalSpaceRole(m.role)).map((m) => [m.id, m.displayName]))
    const list: CrmOwnerOption[] = []
    for (const row of accessRows) {
      const name = nameById.get(row.user_id)
      if (name) list.push({ id: row.user_id, name })
    }
    return list
  }, [accessRows, members])
  const ownerNameById = useMemo(() => new Map(owners.map((o) => [o.id, o.name])), [owners])

  return { owners, ownerNameById }
}
