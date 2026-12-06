import { Suspense } from 'react'
import { SearchClient } from './SearchClient'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

export default async function CrmSearchPage({ params }: Props) {
  const { orgId, spaceId } = await params
  return (
    <Suspense fallback={<div className="flex-1" />}>
      <SearchClient orgId={orgId} spaceId={spaceId} />
    </Suspense>
  )
}
