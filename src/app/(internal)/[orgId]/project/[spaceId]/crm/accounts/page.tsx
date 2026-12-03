import { Suspense } from 'react'
import { AccountsClient } from './AccountsClient'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

export default async function CrmAccountsPage({ params }: Props) {
  const { orgId, spaceId } = await params
  return (
    <Suspense fallback={<div className="flex-1" />}>
      <AccountsClient orgId={orgId} spaceId={spaceId} />
    </Suspense>
  )
}
