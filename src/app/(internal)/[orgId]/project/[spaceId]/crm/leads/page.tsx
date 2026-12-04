import { Suspense } from 'react'
import { LeadsClient } from './LeadsClient'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

export default async function CrmLeadsPage({ params }: Props) {
  const { orgId, spaceId } = await params
  return (
    <Suspense fallback={<div className="flex-1" />}>
      <LeadsClient orgId={orgId} spaceId={spaceId} />
    </Suspense>
  )
}
