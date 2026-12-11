import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SfConnectionView, UseSfConnectionResult } from '@/lib/hooks/useSfConnection'

const mocks = vi.hoisted(() => ({
  hook: null as unknown as UseSfConnectionResult,
  search: new URLSearchParams(),
  replace: vi.fn(),
}))

vi.mock('@/lib/hooks/useSfConnection', () => ({
  useSfConnection: () => mocks.hook,
}))

vi.mock('next/navigation', () => ({
  useSearchParams: () => mocks.search,
  useRouter: () => ({ replace: mocks.replace }),
  usePathname: () => '/org-1/project/space-1/settings',
}))

// 同期の設定の欄は自分のテストで見る。ここでは QueryClient なしで描けるよう差し替える
vi.mock('@/components/crm/SalesforceSyncSettings', () => ({
  SalesforceSyncSettings: ({ spaceId, sfOrgId }: { spaceId: string; sfOrgId: string }) => (
    <div data-testid="sync-settings-stub">
      {spaceId}:{sfOrgId}
    </div>
  ),
}))

import { SalesforceConnectionSettings } from '@/components/crm/SalesforceConnectionSettings'

const SPACE = 'space-1'

const active: SfConnectionView = {
  sf_org_id: '00D000000000001AAA',
  instance_url: 'https://acme.my.salesforce.com',
  login_host: 'acme.my.salesforce.com',
  status: 'active',
  last_error_code: null,
  connected_at: '2026-12-09T00:00:00+00:00',
}

function hook(over: Partial<UseSfConnectionResult> = {}): UseSfConnectionResult {
  return {
    connection: null,
    isPending: false,
    isError: false,
    refetch: vi.fn(),
    startConnect: vi.fn(async () => 'https://login.salesforce.com/services/oauth2/authorize?x=1'),
    disconnect: vi.fn(async () => ({ revoked: true })),
    ...over,
  }
}

beforeEach(() => {
  mocks.search = new URLSearchParams()
  mocks.replace.mockReset()
  mocks.hook = hook()
})

describe('つないでいないとき', () => {
  it('本番を選んで押すと、login.salesforce.com で始めて認可画面へ移る', async () => {
    const navigate = vi.fn()
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={navigate} />)
    fireEvent.click(screen.getByRole('button', { name: 'Salesforce につなぐ' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('https://login.salesforce.com/services/oauth2/authorize?x=1'))
    expect(mocks.hook.startConnect).toHaveBeenCalledWith('login.salesforce.com')
  })

  it('Sandbox を選ぶと test.salesforce.com で始める', async () => {
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    fireEvent.click(screen.getByLabelText(/Sandbox/))
    fireEvent.click(screen.getByRole('button', { name: 'Salesforce につなぐ' }))
    await waitFor(() => expect(mocks.hook.startConnect).toHaveBeenCalledWith('test.salesforce.com'))
  })

  it('私のドメインは正しいホスト名を入れるまで押せない', async () => {
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    fireEvent.click(screen.getByLabelText(/私のドメイン/))
    const button = screen.getByRole('button', { name: 'Salesforce につなぐ' })
    expect(button).toBeDisabled()
    const input = screen.getByLabelText('私のドメインのホスト名')
    fireEvent.change(input, { target: { value: 'acme.my.salesforce.com.evil.com' } })
    expect(button).toBeDisabled()
    fireEvent.change(input, { target: { value: 'https://acme.my.salesforce.com' } })
    expect(button).toBeEnabled()
    fireEvent.click(button)
    await waitFor(() => expect(mocks.hook.startConnect).toHaveBeenCalledWith('acme.my.salesforce.com'))
  })

  it('始められなかったら文言を出し、画面は移らない', async () => {
    mocks.hook = hook({ startConnect: vi.fn(async () => Promise.reject(new Error('forbidden'))) })
    const navigate = vi.fn()
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={navigate} />)
    fireEvent.click(screen.getByRole('button', { name: 'Salesforce につなぐ' }))
    expect(await screen.findByText(/接続する権限がありません/)).toBeInTheDocument()
    expect(navigate).not.toHaveBeenCalled()
  })
})

describe('つないでいるとき', () => {
  it('組織 ID と接続先を出す', () => {
    mocks.hook = hook({ connection: active })
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    expect(screen.getByText('00D000000000001AAA')).toBeInTheDocument()
    expect(screen.getByText('https://acme.my.salesforce.com')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Salesforce につなぐ' })).toBeNull()
  })

  it('つながっていて有効なときだけ、取り込みの設定の欄を出す（つないでいない・つなぎ直しが要るときは出さない）', () => {
    mocks.hook = hook({ connection: active })
    const { rerender } = render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    expect(screen.getByTestId('sync-settings-stub')).toHaveTextContent(`${SPACE}:00D000000000001AAA`)
    mocks.hook = hook({ connection: { ...active, status: 'needs_reauth', last_error_code: 'invalid_grant' } })
    rerender(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    expect(screen.queryByTestId('sync-settings-stub')).toBeNull()
    mocks.hook = hook({ connection: null })
    rerender(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    expect(screen.queryByTestId('sync-settings-stub')).toBeNull()
  })

  it('切断はその場で確かめてから送る。やめると送らない', async () => {
    mocks.hook = hook({ connection: active })
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '切断' }))
    fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
    expect(mocks.hook.disconnect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '切断' }))
    fireEvent.click(screen.getByRole('button', { name: '切断する' }))
    await waitFor(() => expect(mocks.hook.disconnect).toHaveBeenCalledTimes(1))
  })

  it('Salesforce 側で取り消せなかったら、手動で取り消す案内を出す', async () => {
    mocks.hook = hook({ connection: active, disconnect: vi.fn(async () => ({ revoked: false })) })
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '切断' }))
    fireEvent.click(screen.getByRole('button', { name: '切断する' }))
    expect(await screen.findByTestId('crm-sf-revoke-manual')).toBeInTheDocument()
  })

  it('つなぎ直しが要るときは、前と同じログイン先でつなぎ直せる', async () => {
    mocks.hook = hook({ connection: { ...active, status: 'needs_reauth', last_error_code: 'invalid_grant' } })
    const navigate = vi.fn()
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={navigate} />)
    expect(screen.getByText(/接続が切れています/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'つなぎ直す' }))
    await waitFor(() => expect(mocks.hook.startConnect).toHaveBeenCalledWith('acme.my.salesforce.com'))
    expect(navigate).toHaveBeenCalled()
  })
})

describe('callback から戻ったとき', () => {
  it('?sf= の結果を文言で出し、URL から sf を外す', async () => {
    mocks.search = new URLSearchParams('section=crm&sf=duplicate_org')
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    expect(await screen.findByText(/ほかのプロジェクトにつながっています/)).toBeInTheDocument()
    expect(mocks.replace).toHaveBeenCalledWith('/org-1/project/space-1/settings?section=crm')
  })

  it('列挙に無い値は出さない', () => {
    mocks.search = new URLSearchParams('section=crm&sf=%3Cscript%3E')
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    expect(screen.queryByTestId('crm-sf-result')).toBeNull()
  })

  it('connected なら状態を読み直す', async () => {
    mocks.search = new URLSearchParams('section=crm&sf=connected')
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite navigate={vi.fn()} />)
    expect(await screen.findByText('Salesforce につなぎました。')).toBeInTheDocument()
    expect(mocks.hook.refetch).toHaveBeenCalled()
  })
})

describe('自分に「編集」のチェックが無いとき', () => {
  it('接続欄を出さず、チェックが要ることを案内する', () => {
    mocks.hook = hook({ connection: active })
    render(<SalesforceConnectionSettings spaceId={SPACE} canWrite={false} navigate={vi.fn()} />)
    expect(screen.getByText(/自分の「編集」のチェックが要ります/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '切断' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Salesforce につなぐ' })).toBeNull()
  })
})
