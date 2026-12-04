import { Suspense } from 'react'
import { TodosClient } from './TodosClient'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

export default async function CrmTodosPage({ params }: Props) {
  const { orgId, spaceId } = await params
  return (
    <Suspense fallback={<div className="flex-1" />}>
      <TodosClient orgId={orgId} spaceId={spaceId} />
    </Suspense>
  )
}
