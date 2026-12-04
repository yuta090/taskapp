'use client'

import { useMemo } from 'react'
import { useCrmSpaceAccess } from '@/lib/hooks/useCrmAccess'
import { useSpaceMembers } from '@/lib/hooks/useSpaceMembers'

export interface CrmOwnerOption {
  id: string
  name: string
}

/**
 * 担当にできる人 = 営業のチェックがある人（名前は space のメンバー一覧から）。
 * 取引先・責任者の一覧と Inspector が同じ名簿を使う。
 */
export function useCrmOwners({ spaceId, orgId, meId }: { spaceId: string; orgId: string; meId: string | null }) {
  const { rows: accessRows } = useCrmSpaceAccess({ spaceId, orgId, meId })
  const { members } = useSpaceMembers(spaceId)

  const owners = useMemo<CrmOwnerOption[]>(() => {
    const nameById = new Map(members.map((m) => [m.id, m.displayName]))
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
