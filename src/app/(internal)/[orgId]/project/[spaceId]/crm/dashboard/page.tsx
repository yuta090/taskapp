import { Suspense } from 'react'
import { CrmDashboardClient } from './CrmDashboardClient'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

export default async function CrmDashboardPage({ params }: Props) {
  const { orgId, spaceId } = await params
  return (
    <Suspense fallback={<div className="flex-1" />}>
      <CrmDashboardClient orgId={orgId} spaceId={spaceId} />
    </Suspense>
  )
}
