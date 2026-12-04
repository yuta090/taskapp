'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { Handshake } from '@phosphor-icons/react'
import { Breadcrumb } from '@/components/shared'
import { AnnouncementBell } from '@/components/announcement/AnnouncementBell'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmAccessMine, selectMyAccess } from '@/lib/hooks/useCrmAccess'

interface CrmShellProps {
  orgId: string
  spaceId: string
  children: ReactNode
}

// タブの並びは Portal と同じ（ToDo / 商談 / リード / 取引先 / 責任者）。まだ作っていないタブは implemented を false にして出さない
// （後の PR で true にするだけで、並びは変わらない）
const TABS = [
  { key: 'todos', label: 'ToDo', implemented: false },
  { key: 'opportunities', label: '商談', implemented: false },
  { key: 'leads', label: 'リード', implemented: false },
  { key: 'accounts', label: '取引先', implemented: true },
  { key: 'contacts', label: '責任者', implemented: true },
] as const
const VISIBLE_TABS = TABS.filter((tab) => tab.implemented)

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
  const denied = !enabledForOrg || (decided && !selectMyAccess(rows, spaceId).canRead)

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
