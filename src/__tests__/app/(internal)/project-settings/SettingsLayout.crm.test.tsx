import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { SettingsLayout } from '@/app/(internal)/[orgId]/project/[spaceId]/settings/SettingsLayout'
import { parseSettingSection } from '@/app/(internal)/[orgId]/project/[spaceId]/settings/types'

/** 設定のサイドナビの「営業」: 許可リストの組織で、付けられる人にだけ出す */

const mockPerms = vi.fn()

vi.mock('@/lib/hooks/useCrmPermissions', () => ({ useCrmPermissions: (...a: unknown[]) => mockPerms(...a) }))
vi.mock('@/lib/hooks/useGitHub', () => ({
  useGitHubInstallation: () => ({ data: null }),
  useGitHubConnection: () => ({ data: null }),
}))
vi.mock('@/lib/hooks/useSlack', () => ({ useSlackWorkspace: () => ({ data: null }) }))
vi.mock('@/lib/hooks/useIntegrations', () => ({ useIntegrations: () => ({ isConnected: () => false, connections: [] }) }))
vi.mock('@/lib/hooks/useSpaceMembers', () => ({ useSpaceMembers: () => ({ members: [{ id: 'user-1', role: 'admin' }] }) }))
vi.mock('@/lib/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { id: 'user-1' }, loading: false, error: null }),
}))
vi.mock('@/app/(internal)/[orgId]/project/[spaceId]/settings/SetupBanner', () => ({ SetupBanner: () => null }))
vi.mock('@/app/(internal)/[orgId]/project/[spaceId]/settings/GeneralSettings', () => ({ GeneralSettings: () => null }))
vi.mock('@/app/(internal)/[orgId]/project/[spaceId]/settings/PresetSettings', () => ({ PresetSettings: () => null }))
vi.mock('@/app/(internal)/[orgId]/project/[spaceId]/settings/CrmAccessSettings', () => ({
  CrmAccessSettings: () => <div data-testid="crm-access-settings" />,
}))

beforeEach(() => vi.clearAllMocks())

describe('SettingsLayout — 「営業」の出し分け', () => {
  it('付けられる人（許可リストの組織）には出る', () => {
    mockPerms.mockReturnValue({ enabledForOrg: true, canManage: true, meId: 'user-1' })
    render(<SettingsLayout orgId="org-1" spaceId="space-1" />)
    expect(screen.getByRole('button', { name: /営業/ })).toBeInTheDocument()
  })

  it('付けられない人には出ない', () => {
    mockPerms.mockReturnValue({ enabledForOrg: true, canManage: false, meId: 'user-1' })
    render(<SettingsLayout orgId="org-1" spaceId="space-1" />)
    expect(screen.queryByRole('button', { name: /営業/ })).toBeNull()
  })

  it('許可リストにない組織には出ない', () => {
    mockPerms.mockReturnValue({ enabledForOrg: false, canManage: false, meId: 'user-1' })
    render(<SettingsLayout orgId="org-1" spaceId="space-1" />)
    expect(screen.queryByRole('button', { name: /営業/ })).toBeNull()
  })
})

describe('SettingsLayout — 最初に開く項目（URL の ?section= から）', () => {
  it('initialSection=crm なら「営業」を開いた状態で出る（Salesforce の接続から戻ってきたとき）', () => {
    mockPerms.mockReturnValue({ enabledForOrg: true, canManage: true, meId: 'user-1' })
    render(<SettingsLayout orgId="org-1" spaceId="space-1" initialSection="crm" />)
    expect(screen.getByTestId('crm-access-settings')).toBeInTheDocument()
  })

  it('parseSettingSection は知らない値・配列・無しを undefined にする', () => {
    expect(parseSettingSection('crm')).toBe('crm')
    expect(parseSettingSection('nope')).toBeUndefined()
    expect(parseSettingSection(['crm'])).toBeUndefined()
    expect(parseSettingSection(undefined)).toBeUndefined()
  })
})
