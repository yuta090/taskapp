'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Handshake } from '@phosphor-icons/react'
import { Breadcrumb } from '@/components/shared'
import { CrmSearchBox } from '@/components/crm/CrmSearchBox'
import { AnnouncementBell } from '@/components/announcement/AnnouncementBell'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmAccessMine, selectMyAccess } from '@/lib/hooks/useCrmAccess'

interface CrmShellProps {
  orgId: string
  spaceId: string
  children: ReactNode
}

// タブの並び: ダッシュボード / ToDo / リード / 商談 / 取引先 / 責任者。リードは商談の前の段階なので、商談より左に置く
// （2026-12-07 ユーザー指定。Portal・SF の既定の並びとは違う）。まだ作っていないタブは implemented を false にして出さない
const TABS = [
  { key: 'dashboard', label: 'ダッシュボード', implemented: true },
  { key: 'todos', label: 'ToDo', implemented: true },
  { key: 'leads', label: 'リード', implemented: true },
  { key: 'opportunities', label: '商談', implemented: true },
  { key: 'accounts', label: '取引先', implemented: true },
  { key: 'contacts', label: '責任者', implemented: true },
] as const
const VISIBLE_TABS = TABS.filter((tab) => tab.implemented)

// 取り込みの入口が、今のタブの種類を引き継ぐための対応（取り込み画面の ?object= の値）
const IMPORT_OBJECT_BY_TAB: Record<(typeof TABS)[number]['key'], string | null> = {
  dashboard: null,
  todos: 'Task',
  opportunities: 'Opportunity',
  leads: 'Lead',
  accounts: 'Account',
  contacts: 'Contact',
}

const NO_ACCESS_MESSAGE = '権限がありません（組織の管理者に依頼してください）'

/**
 * 営業の枠: 見出し + タブ + 権限の門番。layout.tsx から置くので、タブを切り替えても作り直されない
 * （取引先などの手元のデータは react-query のキャッシュに残り、切り替えで通信しない）。
 *
 * 門番は「分からないうちは中身を先に出す」。自分のチェックの確認を待つと、取引先の読み込みが
 * 1 往復ぶん遅れるため。チェックが無い人は RLS で 0 行しか返らず、確認が済んだ時点でメッセージに替わる。
 */
export function CrmShell({ orgId, spaceId, children }: CrmShellProps) {
  const pathname = usePathname()
  const basePath = `/${orgId}/project/${spaceId}`
  const { enabledForOrg } = useCrmPermissions(orgId, spaceId)
  const { rows, isPending, isLoadingError } = useCrmAccessMine(orgId, { enabled: enabledForOrg })

  const decided = !isPending && !isLoadingError
  const { canRead, canWrite } = selectMyAccess(rows, spaceId)
  const denied = !enabledForOrg || (decided && !canRead)

  // 取り込みの入口。編集のチェックがある人だけ。今のタブの種類を ?object= で引き継ぐ
  const importPath = `${basePath}/crm/import`
  const importActive = pathname.startsWith(importPath)
  const currentTab = VISIBLE_TABS.find((tab) => pathname.startsWith(`${basePath}/crm/${tab.key}`))
  const importObject = currentTab ? IMPORT_OBJECT_BY_TAB[currentTab.key] : null
  const importHref = importObject ? `${importPath}?object=${importObject}` : importPath

  return (
    <div className="flex-1 min-h-0 flex flex-col bg-surface">
      <header className="h-12 border-b border-gray-100 flex items-center px-5 flex-shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <Handshake className="text-lg text-gray-500 flex-shrink-0" aria-hidden />
          <h1 className="sr-only">営業</h1>
          <Breadcrumb items={[{ label: 'プロジェクト', href: basePath }, { label: '営業' }]} />
        </div>
        {/* お知らせベルはヘッダーの右端（data-header-bell があると AppShell のベルだけの 1 行が消える） */}
        <div data-header-bell className="ml-auto hidden md:block">
          <AnnouncementBell />
        </div>
      </header>

      {!denied && (
        <nav aria-label="営業のタブ" className="flex items-center gap-1 px-4 pt-2 bg-surface border-b border-gray-200 flex-shrink-0">
          {VISIBLE_TABS.map((tab) => {
            const href = `${basePath}/crm/${tab.key}`
            const active = pathname.startsWith(href)
            return (
              <Link
                key={tab.key}
                href={href}
                aria-current={active ? 'page' : undefined}
                className={`px-3 py-2 text-xs font-medium rounded-t transition-colors ${
                  active
                    ? 'text-gray-900 bg-gray-50 border border-gray-200 border-b-transparent -mb-px'
                    : 'text-gray-500 hover:text-gray-700 hover:bg-gray-50'
                }`}
              >
                {tab.label}
              </Link>
            )
          })}
          {/* 検索欄（横断検索）は右端。取り込みの入口はその右 */}
          <div className="ml-auto pb-1">
            <CrmSearchBox orgId={orgId} spaceId={spaceId} />
          </div>
          {canWrite && (
            <Link
              href={importActive ? importPath : importHref}
              aria-current={importActive ? 'page' : undefined}
              className={`px-3 py-2 text-xs font-medium rounded-t transition-colors ${
                importActive
                  ? 'text-gray-900 bg-gray-50 border border-gray-200 border-b-transparent -mb-px'
                  : 'text-gray-500 hover:text-gray-700 hover:bg-gray-50'
              }`}
            >
              取り込み
            </Link>
          )}
        </nav>
      )}

      {denied ? (
        <div className="flex-1 flex items-center justify-center px-6">
          <p className="text-sm text-gray-500">{NO_ACCESS_MESSAGE}</p>
        </div>
      ) : (
        children
      )}
    </div>
  )
}
