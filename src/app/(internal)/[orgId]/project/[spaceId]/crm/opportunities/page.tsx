import { Suspense } from 'react'
import { OpportunitiesClient } from './OpportunitiesClient'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

export default async function CrmOpportunitiesPage({ params }: Props) {
  const { orgId, spaceId } = await params
  return (
    <Suspense fallback={<div className="flex-1" />}>
      <OpportunitiesClient orgId={orgId} spaceId={spaceId} />
    </Suspense>
  )
}
