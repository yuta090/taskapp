import { redirect } from 'next/navigation'

interface Props {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
}

// 営業の入口。タブの先頭（ダッシュボード・CRM_SPEC 3-9）へ送る
export default async function CrmIndexPage({ params }: Props) {
  const { orgId, spaceId } = await params
  redirect(`/${orgId}/project/${spaceId}/crm/dashboard`)
}
