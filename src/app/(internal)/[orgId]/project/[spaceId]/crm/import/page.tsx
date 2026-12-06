import { Suspense } from 'react'
import { ImportClient } from './ImportClient'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

export default async function CrmImportPage({ params }: Props) {
  const { orgId, spaceId } = await params
  return (
    <Suspense fallback={<div className="flex-1" />}>
      <ImportClient orgId={orgId} spaceId={spaceId} />
    </Suspense>
  )
}
