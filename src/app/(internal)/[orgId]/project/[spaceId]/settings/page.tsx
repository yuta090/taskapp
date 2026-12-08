import { SettingsHeader } from './SettingsHeader'
import { SettingsLayout } from './SettingsLayout'
import { parseSettingSection } from './types'

interface PageProps {
  params: Promise<{
    orgId: string
    spaceId: string
  }>
  searchParams: Promise<{ section?: string | string[] }>
}

export default async function SettingsPage({ params, searchParams }: PageProps) {
  const [{ orgId, spaceId }, { section }] = await Promise.all([params, searchParams])

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <SettingsHeader orgId={orgId} spaceId={spaceId} />
      <SettingsLayout orgId={orgId} spaceId={spaceId} initialSection={parseSettingSection(section)} />
    </div>
  )
}
