import { Suspense } from 'react'
import { CrossAccountsClient } from './CrossAccountsClient'

interface Props {
  params: Promise<{
    orgId: string
  }>
}

export default async function CrmCrossAccountsPage({ params }: Props) {
  const { orgId } = await params
  return (
    <Suspense fallback={<div className="flex-1" />}>
      <CrossAccountsClient orgId={orgId} />
    </Suspense>
  )
}
