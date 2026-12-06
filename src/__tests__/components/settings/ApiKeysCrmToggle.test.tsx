import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import ApiKeysSettingsPage from '@/app/settings/api-keys/page'

/**
 * APIキーの「営業データを扱う」スイッチ（PR10a）。既定はオフ。
 * 押したらすぐ反映し（保存ボタンは無い）、失敗したら元に戻して理由を出す。
 */

vi.mock('@/lib/hooks/useCurrentUser', () => ({
  useCurrentUser: () => ({ user: { id: 'user-1' }, loading: false, error: null }),
}))
vi.mock('@/lib/hooks/useUserSpaces', () => ({
  useUserSpaces: () => ({ spaces: [], loading: false, error: null, refetch: vi.fn() }),
}))
vi.mock('@/components/shared', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), ConfirmDialog: null }),
  SettingsBackButton: () => <div />,
}))
const toastError = vi.fn()
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: (...a: unknown[]) => toastError(...a) } }))
vi.mock('@/components/settings/CliSetupGuide', () => ({ CliSetupGuide: () => <div /> }))

const setCrm = vi.fn()
vi.mock('@/lib/api-keys/crmFlag', () => ({
  setApiKeyCrmEnabled: (...a: unknown[]) => setCrm(...a),
}))

function key(id: string, crm?: boolean, issuedVia?: 'manual' | 'oauth') {
  return {
    id,
    name: `Key ${id}`,
    key_prefix: 'tsk_abc...',
    created_at: '2026-09-01T00:00:00Z',
    last_used_at: null,
    expires_at: null,
    is_active: true,
    scope: 'user',
    space_id: null,
    allowed_space_ids: [],
    allowed_actions: ['read'],
    ...(crm === undefined ? {} : { crm_enabled: crm }),
    ...(issuedVia === undefined ? {} : { issued_via: issuedVia }),
  }
}

function renderPage() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <ApiKeysSettingsPage />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  setCrm.mockResolvedValue(undefined)
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ data: [key('k1', false, 'manual'), key('k2', true), key('k3'), key('k4', false, 'oauth')] }),
  })
})

describe('APIキーの「営業データを扱う」スイッチ', () => {
  it('既定はオフ（crm_enabled が false・列が無い鍵はオフ、true の鍵だけオン）', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('Key k1')).toBeInTheDocument())
    expect(screen.getByTestId('crm-enabled-k1')).not.toBeChecked()
    expect(screen.getByTestId('crm-enabled-k2')).toBeChecked()
    expect(screen.getByTestId('crm-enabled-k3')).not.toBeChecked()
  })

  it('押すとすぐオンになり、RPC に鍵と新しい値を渡す', async () => {
    let resolve!: () => void
    setCrm.mockReturnValue(new Promise<void>((r) => (resolve = r)))
    renderPage()
    await waitFor(() => expect(screen.getByText('Key k1')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('crm-enabled-k1'))
    // 通信が終わっていない（RPC が未完了）うちに反映される
    await waitFor(() => expect(screen.getByTestId('crm-enabled-k1')).toBeChecked())
    expect(setCrm).toHaveBeenCalledWith('k1', true)
    resolve()
  })

  it('オンの鍵を押すとオフにする', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('Key k2')).toBeInTheDocument())
    fireEvent.click(screen.getByTestId('crm-enabled-k2'))
    await waitFor(() => expect(screen.getByTestId('crm-enabled-k2')).not.toBeChecked())
    expect(setCrm).toHaveBeenCalledWith('k2', false)
  })

  it('失敗したら元に戻し、理由を出す（ほかの鍵は変えない）', async () => {
    setCrm.mockRejectedValue(new Error('営業データを扱う設定にできません。'))
    renderPage()
    await waitFor(() => expect(screen.getByText('Key k1')).toBeInTheDocument())

    fireEvent.click(screen.getByTestId('crm-enabled-k1'))
    await waitFor(() => expect(toastError).toHaveBeenCalledWith('営業データを扱う設定にできません。'))
    expect(screen.getByTestId('crm-enabled-k1')).not.toBeChecked()
    expect(screen.getByTestId('crm-enabled-k2')).toBeChecked()
  })

  it('OAuth で作られた鍵にはスイッチを出さない（手で発行した鍵・種別が無い鍵には出す）', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('Key k4')).toBeInTheDocument())
    expect(screen.queryByTestId('crm-enabled-k4')).toBeNull()
    expect(screen.getByTestId('crm-enabled-k1')).toBeInTheDocument()
    expect(screen.getByTestId('crm-enabled-k3')).toBeInTheDocument()
  })

  it('保存ボタンは無い', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('Key k1')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /保存/ })).toBeNull()
  })
})
