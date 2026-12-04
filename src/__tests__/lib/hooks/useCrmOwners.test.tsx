import { describe, it, expect, vi } from 'vitest'
import { renderHook } from '@testing-library/react'

const mocks = vi.hoisted(() => ({ access: vi.fn(), members: vi.fn() }))
vi.mock('@/lib/hooks/useCrmAccess', () => ({ useCrmSpaceAccess: (...a: unknown[]) => mocks.access(...a) }))
vi.mock('@/lib/hooks/useSpaceMembers', () => ({ useSpaceMembers: (...a: unknown[]) => mocks.members(...a) }))

import { useCrmOwners } from '@/lib/hooks/useCrmOwners'

const member = (id: string, role: string) => ({ id, displayName: `名前-${id}`, avatarUrl: null, role })

describe('useCrmOwners', () => {
  it('担当にできるのは、営業のチェックがあって、今も社内（admin / editor / viewer）の人だけ', () => {
    mocks.access.mockReturnValue({
      rows: ['u-admin', 'u-editor', 'u-client', 'u-vendor', 'u-nocheck-member'].map((id) => ({ space_id: 's1', org_id: 'o1', user_id: id, can_write: true })),
      isPending: false,
    })
    mocks.members.mockReturnValue({
      members: [member('u-admin', 'admin'), member('u-editor', 'editor'), member('u-client', 'client'), member('u-vendor', 'vendor'), member('u-other', 'editor')],
      isPending: false,
    })
    const { result } = renderHook(() => useCrmOwners({ spaceId: 's1', orgId: 'o1', meId: 'u-admin' }))
    expect(result.current.owners.map((o) => o.id)).toEqual(['u-admin', 'u-editor'])
    expect(result.current.ownerNameById.get('u-client')).toBeUndefined()
  })
})
