import React from 'react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { IntegrationsConsoleClient } from '@/app/(internal)/[orgId]/secretary/integrations/IntegrationsConsoleClient'
import { getSetupGuide } from '@/lib/integrations/setupGuides'
import type { SinkMeta } from '@/lib/hooks/useSinks'
import type { IntegrationId } from '@/lib/integrations/registry'

/**
 * IntegrationsConsoleClient — 「ツール連携」タブ。左レール(ToolRail)＋右詳細
 * (surfaceで出し分け: connector→ConnectorSyncPane / sink→SinkProviderPanel /
 * catalogのうちアダプタ実装済み(backlog等)→TaskSyncConnectPanel / それ以外の
 * export・catalog→ToolConnectOverview)。Inspectorは使わない。モーダル禁止・保存ボタンなし。
 */

const { useSinksMock } = vi.hoisted(() => ({ useSinksMock: vi.fn() }))
vi.mock('@/lib/hooks/useSinks', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/hooks/useSinks')>()
  return { ...actual, useSinks: (...args: unknown[]) => useSinksMock(...args) }
})

vi.mock('@/components/secretary/integrations/ToolRail', () => ({
  ToolRail: ({
    selectedId,
    onSelect,
  }: {
    selectedId: IntegrationId
    onSelect: (id: IntegrationId) => void
  }) => (
    <div data-testid="tool-rail">
      <span data-testid="tool-rail-selected">{selectedId}</span>
      {(['google_tasks', 'notion', 'backlog', 'wrike', 'csv_export', 'generic_inbound', 'webhook', 'kintone', 'salesforce'] as IntegrationId[]).map((id) => (
        <button key={id} onClick={() => onSelect(id)}>
          select-{id}
        </button>
      ))}
    </div>
  ),
}))

vi.mock('@/components/secretary/integrations/ConnectorSyncPane', () => ({
  ConnectorSyncPane: ({ orgId }: { orgId: string }) => <div data-testid="connector-sync-pane">{orgId}</div>,
}))

vi.mock('@/components/secretary/integrations/GenericInboundPanel', () => ({
  GenericInboundPanel: ({ orgId }: { orgId: string }) => <div data-testid="generic-inbound-panel">{orgId}</div>,
}))

vi.mock('@/components/secretary/integrations/SinkProviderPanel', () => ({
  SinkProviderPanel: ({
    provider,
    onCreated,
  }: {
    provider: string
    onCreated: (sink: SinkMeta, secret?: string) => void
  }) => (
    <div data-testid="sink-provider-panel">
      <span data-testid="sink-provider-panel-provider">{provider}</span>
      <button onClick={() => onCreated({ id: 'sink-new' } as SinkMeta, 'whsec_created')}>simulate-create</button>
    </div>
  ),
}))

vi.mock('@/components/secretary/integrations/ToolConnectOverview', () => ({
  ToolConnectOverview: ({ def }: { def: { id: IntegrationId } }) => (
    <div data-testid="tool-connect-overview">{def.id}</div>
  ),
}))

vi.mock('@/components/secretary/integrations/TaskSyncConnectPanel', () => ({
  TaskSyncConnectPanel: ({ orgId, integrationId }: { orgId: string; integrationId: IntegrationId }) => (
    <div data-testid="task-sync-connect-panel">
      {orgId}:{integrationId}
    </div>
  ),
}))

vi.mock('@/components/secretary/integrations/NotionImportPanel', () => ({
  NotionImportPanel: ({ orgId }: { orgId: string }) => <div data-testid="notion-import-panel">{orgId}</div>,
}))

vi.mock('@/components/secretary/integrations/KintoneConnectPanel', () => ({
  KintoneConnectPanel: ({ orgId }: { orgId: string }) => <div data-testid="kintone-connect-panel">{orgId}</div>,
}))

beforeEach(() => {
  vi.clearAllMocks()
  useSinksMock.mockReturnValue({
    sinks: [],
    viewerRole: 'owner',
    notionConnection: { connected: false, workspaceName: null },
    googleSheetsConnection: { connected: false },
    isLoading: false,
    error: null,
  })
})

describe('IntegrationsConsoleClient', () => {
  it('SecretaryTabNavを自前で描画しない(タブバーは親のsecretary/layout.tsxが持つ)', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    expect(screen.queryByTestId('secretary-tab-integrations')).not.toBeInTheDocument()
  })

  it('左にToolRailを描画する', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    expect(screen.getByTestId('tool-rail')).toBeInTheDocument()
  })

  it('既定でgoogle_tasksが選択され、ConnectorSyncPaneが出る', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    expect(screen.getByTestId('tool-rail-selected')).toHaveTextContent('google_tasks')
    expect(screen.getByTestId('connector-sync-pane')).toHaveTextContent('org-1')
    expect(screen.queryByTestId('sink-provider-panel')).not.toBeInTheDocument()
    expect(screen.queryByTestId('tool-connect-overview')).not.toBeInTheDocument()
  })

  it('sinkサービス(notion)を選択するとSinkProviderPanelが出る', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-notion'))
    expect(screen.getByTestId('sink-provider-panel')).toBeInTheDocument()
    expect(screen.getByTestId('sink-provider-panel-provider')).toHaveTextContent('notion')
    expect(screen.queryByTestId('connector-sync-pane')).not.toBeInTheDocument()
  })

  /**
   * Notionはsurface='sink'のまま(書き出しUIを壊さない)、connectorKindも持つ唯一のツール。
   * 書き出し(SinkProviderPanel)に加えて取り込み(NotionImportPanel)も出す。出し分けはsurfaceでは
   * なくconnectorKind(実装済みか)で判定するため、他のsinkツール(webhook等・connectorKind無し)では
   * 出ないことも併せて固定する。
   */
  it('Notion選択時はSinkProviderPanelに加えてNotionImportPanelも出す(書き出しと取り込みは別の関心事)', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-notion'))
    expect(screen.getByTestId('sink-provider-panel')).toBeInTheDocument()
    expect(screen.getByTestId('notion-import-panel')).toHaveTextContent('org-1')
  })

  it('connectorKindを持たないsinkツール(webhook)ではNotionImportPanelを出さない', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-webhook'))
    expect(screen.getByTestId('sink-provider-panel')).toBeInTheDocument()
    expect(screen.queryByTestId('notion-import-panel')).not.toBeInTheDocument()
  })

  it('planned(backlog)だがアダプタ実装済みのツールを選択するとTaskSyncConnectPanelが出る', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-backlog'))
    expect(screen.getByTestId('task-sync-connect-panel')).toHaveTextContent('org-1:backlog')
    expect(screen.queryByTestId('tool-connect-overview')).not.toBeInTheDocument()
  })

  it('planned かつアダプタ未実装(wrike)を選択するとToolConnectOverviewが出る', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-wrike'))
    expect(screen.getByTestId('tool-connect-overview')).toHaveTextContent('wrike')
    expect(screen.queryByTestId('task-sync-connect-panel')).not.toBeInTheDocument()
  })

  it('export(csv_export)を選択するとToolConnectOverviewが出る', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-csv_export'))
    expect(screen.getByTestId('tool-connect-overview')).toHaveTextContent('csv_export')
  })

  it('project_settings(salesforce)を選択するとToolConnectOverviewだけが出る(接続の実体はカタログ側に持たない)', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-salesforce'))
    expect(screen.getByTestId('tool-connect-overview')).toHaveTextContent('salesforce')
    expect(screen.queryByTestId('connector-sync-pane')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-sync-connect-panel')).not.toBeInTheDocument()
    expect(screen.queryByTestId('sink-provider-panel')).not.toBeInTheDocument()
  })

  it('connectorだがgeneric_inboundを選択するとGenericInboundPanelが出る(ConnectorSyncPaneやTaskSyncConnectPanelではない)', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-generic_inbound'))
    expect(screen.getByTestId('generic-inbound-panel')).toHaveTextContent('org-1')
    expect(screen.queryByTestId('connector-sync-pane')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-sync-connect-panel')).not.toBeInTheDocument()
  })

  /**
   * kintoneはAPIトークンがアプリ単位で発行されるため、汎用のTaskSyncConnectPanel/
   * ConnectorSyncPaneではなく専用のKintoneConnectPanelを出す(generic_inboundと同じ「connector
   * surfaceだが接続の作り方が別物」の扱い)。
   */
  it('connectorだがkintoneを選択するとKintoneConnectPanelが出る(TaskSyncConnectPanelやConnectorSyncPaneではない)', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-kintone'))
    expect(screen.getByTestId('kintone-connect-panel')).toHaveTextContent('org-1')
    expect(screen.queryByTestId('connector-sync-pane')).not.toBeInTheDocument()
    expect(screen.queryByTestId('task-sync-connect-panel')).not.toBeInTheDocument()
  })

  it('sinkパネルの作成完了(onCreated)でsecretを一度だけバナー表示する。閉じると消える', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-notion'))
    fireEvent.click(screen.getByText('simulate-create'))
    expect(screen.getByText('whsec_created')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '閉じる' }))
    expect(screen.queryByText('whsec_created')).not.toBeInTheDocument()
  })

  it('別ツールへ選択を切り替えるとsecretバナーが消える', () => {
    render(<IntegrationsConsoleClient orgId="org-1" />)
    fireEvent.click(screen.getByText('select-notion'))
    fireEvent.click(screen.getByText('simulate-create'))
    expect(screen.getByText('whsec_created')).toBeInTheDocument()

    fireEvent.click(screen.getByText('select-google_tasks'))
    expect(screen.queryByText('whsec_created')).not.toBeInTheDocument()
  })

  /**
   * 連携のしかた — 接続画面には「APIキー」欄しか無く、どこでキーを取るのか分からなかった。
   * 選択中のツールの手順を、接続パネルの手前で開けるようにする。
   */
  describe('連携のしかた', () => {
    it('選択中のツールの「連携のしかた」ボタンを出す', () => {
      render(<IntegrationsConsoleClient orgId="org-1" />)
      expect(screen.getByRole('button', { name: /連携のしかた/ })).toBeInTheDocument()
    })

    it('押すとそのツールの手順が開く(backlog)', () => {
      render(<IntegrationsConsoleClient orgId="org-1" />)
      fireEvent.click(screen.getByText('select-backlog'))
      fireEvent.click(screen.getByRole('button', { name: /連携のしかた/ }))
      expect(screen.getByText(getSetupGuide('backlog')!.steps[0])).toBeInTheDocument()
    })

    it('ツールを切り替えると手順は閉じた状態に戻る(前のツールの手順が残らない)', () => {
      render(<IntegrationsConsoleClient orgId="org-1" />)
      fireEvent.click(screen.getByText('select-backlog'))
      fireEvent.click(screen.getByRole('button', { name: /連携のしかた/ }))
      expect(screen.getByText(getSetupGuide('backlog')!.steps[0])).toBeInTheDocument()

      fireEvent.click(screen.getByText('select-generic_inbound'))
      expect(screen.queryByText(getSetupGuide('backlog')!.steps[0])).not.toBeInTheDocument()
    })

    it('近日対応(wrike)ではボタンを出さない(まだ繋げないため)', () => {
      render(<IntegrationsConsoleClient orgId="org-1" />)
      fireEvent.click(screen.getByText('select-wrike'))
      expect(screen.queryByRole('button', { name: /連携のしかた/ })).not.toBeInTheDocument()
    })
  })
})
