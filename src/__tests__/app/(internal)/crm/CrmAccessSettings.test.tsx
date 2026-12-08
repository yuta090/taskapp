import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, within, fireEvent } from '@testing-library/react'
import { CrmAccessSettings } from '@/app/(internal)/[orgId]/project/[spaceId]/settings/CrmAccessSettings'

/**
 * 設定の「営業」の節。付けられる人 かつ 許可リストの組織にだけ出す。
 * 中身は「使い始める」ボタン（未開始）と、社内の人ごとの「見る」「編集」のチェック（その場で保存）。
 */

const mockPerms = vi.fn()
const mockSpaceMembers = vi.fn()
const mockOrgMembers = vi.fn()
const mockSpaceAccess = vi.fn()
const setLevel = vi.fn()
const enableSpace = vi.fn()

vi.mock('@/lib/hooks/useCrmPermissions', () => ({ useCrmPermissions: (...a: unknown[]) => mockPerms(...a) }))
vi.mock('@/lib/hooks/useSpaceMembers', () => ({ useSpaceMembers: (...a: unknown[]) => mockSpaceMembers(...a) }))
vi.mock('@/lib/hooks/useOrgMembers', () => ({ useOrgMembers: (...a: unknown[]) => mockOrgMembers(...a) }))
vi.mock('@/lib/hooks/useCrmAccess', () => ({ useCrmSpaceAccess: (...a: unknown[]) => mockSpaceAccess(...a) }))
vi.mock('@/components/crm/CustomFieldDefsSettings', () => ({
  CustomFieldDefsSettings: ({ canRead }: { canRead: boolean }) => (
    <div data-testid="custom-field-defs-stub" data-can-read={String(canRead)} />
  ),
}))
vi.mock('@/components/crm/PicklistSettings', () => ({
  PicklistSettings: ({ canRead }: { canRead: boolean }) => <div data-testid="picklist-settings-stub" data-can-read={String(canRead)} />,
}))
vi.mock('@/components/crm/SalesforceConnectionSettings', () => ({
  SalesforceConnectionSettings: ({ canWrite }: { canWrite: boolean }) => (
    <div data-testid="sf-connection-settings-stub" data-can-write={String(canWrite)} />
  ),
}))
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

const ME = 'user-me'

function member(id: string, displayName: string, role: string) {
  return { id, displayName, avatarUrl: null, role }
}
function orgMember(userId: string, role: string, email: string | null = null) {
  return { userId, role, email }
}

function setup(opts: {
  perms?: { enabledForOrg: boolean; canManage: boolean }
  rows?: Array<{ user_id: string; can_write: boolean }>
  spaceMembers?: ReturnType<typeof member>[]
  orgMembers?: ReturnType<typeof orgMember>[]
  orgPending?: boolean
}) {
  mockPerms.mockReturnValue({ enabledForOrg: true, canManage: true, meId: ME, ...(opts.perms ?? {}) })
  mockSpaceMembers.mockReturnValue({
    members: opts.spaceMembers ?? [
      member(ME, '田中', 'admin'),
      member('u-yamada', '山田', 'editor'),
      member('u-sato', '佐藤', 'viewer'),
      member('u-client', '相手先さん', 'client'),
      member('u-vendor', '外注さん', 'vendor'),
    ],
    isPending: false,
  })
  const orgMembers = opts.orgMembers ?? [
    orgMember(ME, 'owner'),
    orgMember('u-yamada', 'member'),
    orgMember('u-sato', 'member'),
    orgMember('u-client', 'client'),
  ]
  mockOrgMembers.mockReturnValue({
    members: orgMembers,
    emailByUserId: new Map(orgMembers.filter((m) => m.email).map((m) => [m.userId, m.email as string])),
    isPending: opts.orgPending ?? false,
  })
  mockSpaceAccess.mockReturnValue({
    rows: (opts.rows ?? []).map((r) => ({ space_id: 'space-1', org_id: 'org-1', ...r })),
    isPending: false,
    setLevel,
    enableSpace,
  })
  return render(<CrmAccessSettings orgId="org-1" spaceId="space-1" />)
}

beforeEach(() => {
  vi.clearAllMocks()
  setLevel.mockResolvedValue(undefined)
  enableSpace.mockResolvedValue(undefined)
})

describe('CrmAccessSettings — 出す・出さない', () => {
  it('付けられない人には何も出さない', () => {
    const { container } = setup({ perms: { enabledForOrg: true, canManage: false } })
    expect(container).toBeEmptyDOMElement()
  })

  it('許可リストにない組織には何も出さない', () => {
    const { container } = setup({ perms: { enabledForOrg: false, canManage: true } })
    expect(container).toBeEmptyDOMElement()
  })

  it('許可リストにない・付けられない人のときは、チェックの一覧を取りに行かない', () => {
    setup({ perms: { enabledForOrg: false, canManage: false } })
    expect(mockSpaceAccess).not.toHaveBeenCalled()
  })

  it('説明に、相手先・外注先には出ないことと、space の管理者の意味を書く', () => {
    setup({ rows: [{ user_id: ME, can_write: true }] })
    expect(screen.getByText(/相手先（クライアント・外注先）には表示されません/)).toBeInTheDocument()
    expect(screen.getByText(/管理者にする人は、営業データを任せられる人/)).toBeInTheDocument()
  })
})

describe('CrmAccessSettings — 項目の設定に渡す閲覧権限', () => {
  it('自分にチェック（見る以上）があれば canRead=true', () => {
    setup({ rows: [{ user_id: ME, can_write: false }] })
    expect(screen.getByTestId('custom-field-defs-stub')).toHaveAttribute('data-can-read', 'true')
  })

  it('自分にチェックが無い管理者は canRead=false', () => {
    setup({ rows: [{ user_id: 'u-yamada', can_write: true }] })
    expect(screen.getByTestId('custom-field-defs-stub')).toHaveAttribute('data-can-read', 'false')
  })
})

describe('CrmAccessSettings — 選択肢の設定に渡す閲覧権限', () => {
  it('自分にチェック（見る以上）があれば canRead=true', () => {
    setup({ rows: [{ user_id: ME, can_write: false }] })
    expect(screen.getByTestId('picklist-settings-stub')).toHaveAttribute('data-can-read', 'true')
  })

  it('自分にチェックが無い管理者は canRead=false', () => {
    setup({ rows: [{ user_id: 'u-yamada', can_write: true }] })
    expect(screen.getByTestId('picklist-settings-stub')).toHaveAttribute('data-can-read', 'false')
  })
})

describe('CrmAccessSettings — 使い始める', () => {
  it('チェックの行が 1 つも無いときは、「営業機能を使い始める」のボタンだけを出す', () => {
    setup({ rows: [] })
    expect(screen.getByRole('button', { name: '営業機能を使い始める' })).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).toBeNull()
  })

  it('押すと enableSpace を呼ぶ', () => {
    setup({ rows: [] })
    fireEvent.click(screen.getByRole('button', { name: '営業機能を使い始める' }))
    expect(enableSpace).toHaveBeenCalledTimes(1)
  })
})

describe('CrmAccessSettings — チェックの一覧', () => {
  const rows = [
    { user_id: ME, can_write: true },
    { user_id: 'u-yamada', can_write: false },
  ]

  it('社内の人だけを並べる（相手先・外注先は出さない）', () => {
    setup({ rows })
    expect(screen.getByText('田中')).toBeInTheDocument()
    expect(screen.getByText('山田')).toBeInTheDocument()
    expect(screen.getByText('佐藤')).toBeInTheDocument()
    expect(screen.queryByText('相手先さん')).toBeNull()
    expect(screen.queryByText('外注さん')).toBeNull()
    expect(screen.queryByRole('button', { name: '営業機能を使い始める' })).toBeNull()
  })

  it('いまの「見る」「編集」を反映する', () => {
    setup({ rows })
    expect(screen.getByRole('checkbox', { name: '田中を見る' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '田中を編集' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '山田を見る' })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: '山田を編集' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: '佐藤を見る' })).not.toBeChecked()
  })

  it('「見る」を付けると、その場で read として保存する（保存ボタンは無い）', () => {
    setup({ rows })
    fireEvent.click(screen.getByRole('checkbox', { name: '佐藤を見る' }))
    expect(setLevel).toHaveBeenCalledWith('u-sato', 'read')
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })

  it('「編集」を付けると、見るも付く（write）', () => {
    setup({ rows })
    fireEvent.click(screen.getByRole('checkbox', { name: '佐藤を編集' }))
    expect(setLevel).toHaveBeenCalledWith('u-sato', 'write')
  })

  it('「見る」を外すと行を消す（none）', () => {
    setup({ rows })
    fireEvent.click(screen.getByRole('checkbox', { name: '山田を見る' }))
    expect(setLevel).toHaveBeenCalledWith('u-yamada', 'none')
  })

  it('他の人の「編集」を外すのは、確かめずにその場で保存する（read に戻る）', () => {
    setup({ rows: [...rows, { user_id: 'u-sato', can_write: true }] })
    fireEvent.click(screen.getByRole('checkbox', { name: '佐藤を編集' }))
    expect(setLevel).toHaveBeenCalledWith('u-sato', 'read')
  })
})

describe('CrmAccessSettings — 自分の「編集」を外すとき', () => {
  const rows = [{ user_id: ME, can_write: true }]

  it('その行の中にひとこと確認を出し、まだ保存しない（モーダルにしない）', () => {
    setup({ rows })
    fireEvent.click(screen.getByRole('checkbox', { name: '田中を編集' }))
    expect(setLevel).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
    const row = screen.getByTestId('crm-access-row-user-me')
    expect(within(row).getByText(/自分の「編集」を外す/)).toBeInTheDocument()
  })

  it('「外す」で保存する。編集だけ外すので read になる', () => {
    setup({ rows })
    fireEvent.click(screen.getByRole('checkbox', { name: '田中を編集' }))
    fireEvent.click(screen.getByRole('button', { name: '外す' }))
    expect(setLevel).toHaveBeenCalledWith(ME, 'read')
  })

  it('「やめる」で何も変えずに閉じる', () => {
    setup({ rows })
    fireEvent.click(screen.getByRole('checkbox', { name: '田中を編集' }))
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(setLevel).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '外す' })).toBeNull()
  })

  it('自分の「見る」を外す（編集も無くなる）ときも確かめる', () => {
    setup({ rows })
    fireEvent.click(screen.getByRole('checkbox', { name: '田中を見る' }))
    expect(setLevel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '外す' }))
    expect(setLevel).toHaveBeenCalledWith(ME, 'none')
  })

  it('自分の「見る」だけのチェックは、確かめずに外せる', () => {
    setup({ rows: [{ user_id: ME, can_write: false }] })
    fireEvent.click(screen.getByRole('checkbox', { name: '田中を見る' }))
    expect(setLevel).toHaveBeenCalledWith(ME, 'none')
  })
})

describe('CrmAccessSettings — 社内でなくなった人', () => {
  it('チェックの行はあるが、いまは社内でない人を別の塊で出し、外せる', () => {
    setup({
      rows: [
        { user_id: ME, can_write: true },
        { user_id: 'u-client', can_write: true }, // 役割が相手先に変わった
        { user_id: 'u-gone', can_write: false }, // 組織を外れた
      ],
    })
    const block = screen.getByTestId('crm-access-former')
    expect(within(block).getByText('社内でなくなった人')).toBeInTheDocument()
    expect(within(block).getByText('相手先さん')).toBeInTheDocument()
    // 名前が引けない人は、user_id の頭だけ
    expect(within(block).getByText(/u-gone/)).toBeInTheDocument()

    fireEvent.click(within(block).getByRole('button', { name: '相手先さんのチェックを外す' }))
    expect(setLevel).toHaveBeenCalledWith('u-client', 'none')
    // 通常の表には混ざらない
    expect(screen.queryByRole('checkbox', { name: '相手先さんを見る' })).toBeNull()
  })

  it('いまも社内の人しかいなければ、この塊は出さない', () => {
    setup({ rows: [{ user_id: ME, can_write: true }] })
    expect(screen.queryByTestId('crm-access-former')).toBeNull()
  })

  it('組織の人の一覧がまだ届いていない間は出さない（社内の人を取り違えないため）', () => {
    setup({ rows: [{ user_id: ME, can_write: true }, { user_id: 'u-org-only', can_write: false }], orgPending: true })
    expect(screen.queryByTestId('crm-access-former')).toBeNull()
  })

  it('組織の owner / admin は、この space の行が無くても社内の人として並べる（社内でなくなった人にしない）', () => {
    setup({
      rows: [{ user_id: ME, can_write: true }, { user_id: 'u-owner2', can_write: true }],
      orgMembers: [orgMember(ME, 'owner'), orgMember('u-owner2', 'owner', 'owner2@example.com')],
    })
    expect(screen.queryByTestId('crm-access-former')).toBeNull()
    expect(screen.getByRole('checkbox', { name: 'owner2@example.comを見る' })).toBeChecked()
  })
})
