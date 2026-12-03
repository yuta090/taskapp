import type { ReactNode } from 'react'
import { CrmShell } from '@/components/crm/CrmShell'

interface Props {
  children: ReactNode
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

export default async function CrmLayout({ children, params }: Props) {
  const { orgId, spaceId } = await params
  return (
    <CrmShell orgId={orgId} spaceId={spaceId}>
      {children}
    </CrmShell>
  )
}
