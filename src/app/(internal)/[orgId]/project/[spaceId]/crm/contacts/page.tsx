import { Suspense } from 'react'
import { ContactsClient } from './ContactsClient'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

export default async function CrmContactsPage({ params }: Props) {
  const { orgId, spaceId } = await params
  return (
    <Suspense fallback={<div className="flex-1" />}>
      <ContactsClient orgId={orgId} spaceId={spaceId} />
    </Suspense>
  )
}
