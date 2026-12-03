import { redirect } from 'next/navigation'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

// 営業の入口。PR1 のタブは「取引先」だけなので、そこへ送る
export default async function CrmIndexPage({ params }: Props) {
  const { orgId, spaceId } = await params
  redirect(`/${orgId}/project/${spaceId}/crm/accounts`)
}
