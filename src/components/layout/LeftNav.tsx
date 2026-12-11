'use client'

import { useState, useEffect, useCallback, useContext, useMemo, memo, useRef, useSyncExternalStore } from 'react'
import { useParams, usePathname, useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { onlineManager, useIsRestoring, useQueryClient } from '@tanstack/react-query'
import {
  Tray,
  Target,
  PencilSimpleLine,
  CaretDown,
  CaretLeft,
  CaretRight,
  Planet,
  Copy,
  ChatCircleText,
  Notebook,
  BookOpen,
  FolderOpen,
  SquaresFour,
  Gear,
  SignOut,
  User,
  GearSix,
  CaretUp,
  Key,
  Plus,
  Check,
  Sliders,
  Bell,
  DotsThree,
  Pencil,
  Trash,
  FolderSimple,
  ArrowUp,
  ArrowDown,
  PlugsConnected,
  ChartBar,
  Lifebuoy,
  Question,
  Robot,
  Plug,
  Handshake,
  Buildings,
} from '@phosphor-icons/react'
import { toast } from 'sonner'
import { useUnreadNotificationCount } from '@/lib/hooks/useUnreadNotificationCount'
import { useCurrentUser } from '@/lib/hooks/useCurrentUser'
import { useUserSpaces } from '@/lib/hooks/useUserSpaces'
import type { UserSpace } from '@/lib/hooks/useUserSpaces'
import { useSpaceGroups } from '@/lib/hooks/useSpaceGroups'
import type { SpaceGroupItem } from '@/lib/hooks/useSpaceGroups'
import { signOutAndLeave } from '@/lib/auth/signOutClient'
import { TruncatedText } from '@/components/shared'
import { SpaceCreateSheet } from '@/components/space/SpaceCreateSheet'
import { ActiveOrgContext } from '@/lib/org/ActiveOrgProvider'
import { resetInternalOnboarding } from '@/components/onboarding/InternalOnboardingWalkthrough'
import { resetSetupChecklist } from '@/components/onboarding/SetupChecklist'
import { useHydrated } from '@/lib/hooks/useHydrated'
import { useCrmAccessMine, selectMyAccess, type CrmMyAccessRow } from '@/lib/hooks/useCrmAccess'
import { useCrmAccountProjectsByProject } from '@/lib/hooks/useCrmAccountProjects'
import { useFetchEpoch, useSettledFetch } from '@/lib/hooks/useFetchEpoch'
import { refetchAfter } from '@/lib/crm/fetchTracker'
import { getSelfAccessHolds, isSelfAccessHeld, subscribeAccountProjectsStore, type SelfAccessHold } from '@/lib/crm/accountProjectsStore'
import { crmQueryKeys } from '@/lib/crm/queryKeys'
import { accountPagePath } from '@/lib/crm/accountProjects'
import { useCrmCrossSpaces } from '@/lib/hooks/useCrmCrossSpaces'
import { isCrmEnabledForOrg } from '@/lib/crm/access'

const STORAGE_KEY = 'taskapp:sidebar:internal:collapsed'
const GROUP_COLLAPSED_KEY = 'taskapp:sidebar:group-collapsed'
const LAST_SPACE_KEY = 'taskapp:sidebar:last-space'

// ハイドレーション前（＝サーバーと同じ表示にしておく間）に使う空配列。呼び出しのたびに
// 新しい配列を作ると依存配列で無駄な再計算を招くため、固定の参照を使い回す。
const EMPTY_SPACES: UserSpace[] = []
const EMPTY_GROUPS: SpaceGroupItem[] = []
const NO_ACCESS_ROWS: readonly CrmMyAccessRow[] = []
const NO_HOLDS: ReadonlyMap<string, SelfAccessHold> = new Map()

/** localStorage からグループ折畳状態を復元 */
function getCollapsedGroups(): Set<string> {
  try {
    const saved = localStorage.getItem(GROUP_COLLAPSED_KEY)
    return saved ? new Set(JSON.parse(saved)) : new Set()
  } catch {
    return new Set()
  }
}

function saveCollapsedGroups(groups: Set<string>) {
  localStorage.setItem(GROUP_COLLAPSED_KEY, JSON.stringify([...groups]))
}

/** 組織ごとの「最後に開いたプロジェクト」を localStorage から復元（受信トレイ等へ移っても開いたままにする） */
function getLastSpaces(): Record<string, string> {
  try {
    const saved = localStorage.getItem(LAST_SPACE_KEY)
    const parsed: unknown = saved ? JSON.parse(saved) : null
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {}
  } catch {
    return {}
  }
}

function saveLastSpace(orgId: string, spaceId: string) {
  try {
    localStorage.setItem(LAST_SPACE_KEY, JSON.stringify({ ...getLastSpaces(), [orgId]: spaceId }))
  } catch {
    // localStorage が使えない（プライベートブラウズ等）ときは覚えないだけ
  }
}

interface NavItemProps {
  href: string
  icon: React.ReactNode
  label: string
  /** collapsed 時は従来どおり label が title になる。展開時にも補足説明を出したい場合に指定 */
  tooltip?: string
  badge?: number
  active?: boolean
  collapsed?: boolean
  onNavigate?: (href: string) => void
}

function NavItem({ href, icon, label, tooltip, badge, active, collapsed, onNavigate }: NavItemProps) {
  return (
    <Link
      href={href}
      onClick={() => onNavigate?.(href)}
      className={`px-2 py-2 rounded cursor-pointer flex items-center group transition-colors relative ${
        collapsed ? 'justify-center' : 'gap-2.5'
      } ${
        active
          ? 'text-gray-900 bg-gray-200/60 font-medium'
          : 'text-gray-600 hover:bg-gray-200/50'
      }`}
      title={collapsed ? label : tooltip}
    >
      <span className="text-xl 2xl:text-2xl text-gray-500 group-hover:text-gray-900 flex-shrink-0">
        {icon}
      </span>
      {!collapsed && (
        <TruncatedText className="text-sm 2xl:text-base">{label}</TruncatedText>
      )}
      {!collapsed && badge !== undefined && badge > 0 && (
        <span aria-live="polite" className="ml-auto text-[10px] 2xl:text-xs px-1.5 py-0.5 rounded bg-gray-900 text-gray-100">
          {badge}
        </span>
      )}
      {collapsed && badge !== undefined && badge > 0 && (
        <span className="absolute top-0.5 right-1 w-2 h-2 bg-gray-900 rounded-full" />
      )}
    </Link>
  )
}

interface SubNavItemProps {
  href: string
  icon: React.ReactNode
  label: string
  active?: boolean
  collapsed?: boolean
  onNavigate?: (href: string) => void
}

function SubNavItem({ href, icon, label, active, collapsed, onNavigate }: SubNavItemProps) {
  return (
    <Link
      href={href}
      onClick={() => onNavigate?.(href)}
      className={`px-2 py-1.5 rounded cursor-pointer flex items-center transition-colors ${
        collapsed ? 'justify-center' : 'gap-2 text-xs 2xl:text-sm'
      } ${
        active
          ? 'text-gray-900 bg-gray-200/60'
          : 'text-gray-500 hover:text-gray-900 hover:bg-gray-200/50'
      }`}
      title={collapsed ? label : undefined}
    >
      <span className={collapsed ? 'text-lg 2xl:text-xl' : 'text-base 2xl:text-lg'}>{icon}</span>
      {!collapsed && <span>{label}</span>}
    </Link>
  )
}

/**
 * 「営業」の入口。許可リストの組織で、この space にチェックがある人にだけ出す。
 * チェックの取得は許可リストの組織だけで行う（それ以外の組織では取りに行かない）。
 * 分からないうち（読み込み中）は出さない。キャッシュがあれば最初から出る。
 */
function CrmSubNavItem({
  orgId,
  spaceId,
  basePath,
  pathname,
  collapsed,
  isActive,
  onNavigate,
}: {
  orgId: string
  spaceId: string
  basePath: string
  pathname: string
  collapsed: boolean
  isActive: (href: string, defaultActive: boolean) => boolean
  onNavigate?: (href: string) => void
}) {
  const { rows } = useCrmAccessMine(orgId)
  if (!selectMyAccess(rows, spaceId).canRead) return null
  return (
    <SubNavItem
      href={`${basePath}/crm/dashboard`}
      icon={<Handshake />}
      label="営業"
      active={isActive(`${basePath}/crm`, pathname.includes(`/project/${spaceId}/crm`))}
      collapsed={collapsed}
      onNavigate={onNavigate}
    />
  )
}

/**
 * プロジェクトの下に出す「取引先: 〇〇」（営業で、このプロジェクトに結んだ取引先）。行を押すと、営業の取引先の一覧でその取引先の Inspector が開く。
 * 結びつきは、展開しているプロジェクト（この部品が出ているもの）の分だけ読む。営業のチェックが 1 つも無い人は取りに行かない。
 * 営業のチェックで読めない space の行・読み込み中・結びつきが無いときは何も出さない。許可リストの組織でだけ使う。
 */
function CrmAccountLinkNavItems({
  orgId,
  projectSpaceId,
  collapsed,
  isActive,
  onNavigate,
}: {
  orgId: string
  projectSpaceId: string
  collapsed: boolean
  isActive: (href: string, defaultActive: boolean) => boolean
  onNavigate?: (href: string) => void
}) {
  // 開いたとき・タブに戻ったときにチェックを取り直す（外された営業の行を、次に開くまで出し続けない）。
  // 取り直しは自分で行う（fetchOnMountByCaller）。「きっかけ（epoch）より後に始まった取得」だけを確認として使うため、
  // きっかけより前に始まった古い取得（権限を取り消す前に始まったもの）が後から成功しても、取引先名・URL は出さない
  const queryClient = useQueryClient()
  const {
    rows: access,
    isError: accessError,
    refetch: refetchAccess,
  } = useCrmAccessMine(orgId, { refreshOnOpen: true, fetchOnMountByCaller: true })
  // 永続キャッシュの復元が終わるまで確認を始めない（復元の最中は取得が走らず、終わると値が差し替わるため。PR18 の顧客（横断）と同じ）
  const isRestoring = useIsRestoring()
  const { epoch, advance } = useFetchEpoch(queryClient, isRestoring ? null : orgId)
  useEffect(() => {
    if (isRestoring) return
    void refetchAfter(queryClient, crmQueryKeys.accessMine(orgId), epoch, (options) => refetchAccess(options))
  }, [queryClient, orgId, epoch, refetchAccess, isRestoring])
  // タブ・ウィンドウに戻ったとき。visibilitychange を伴わない focus だけの復帰でも、権限を取り直す
  useEffect(() => {
    const onReturn = () => {
      if (document.visibilityState === 'hidden') return
      advance()
    }
    window.addEventListener('focus', onReturn)
    document.addEventListener('visibilitychange', onReturn)
    return () => {
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onReturn)
    }
  }, [advance])
  // 再接続（offline→online）でも権限を取り直す。この購読の自動の再取得は止めてあり、権限のキャッシュが新しいと他の購読も再取得しない
  useEffect(() => {
    return onlineManager.subscribe((online) => {
      if (online) advance()
    })
  }, [advance])
  // きっかけ以降に始まった取得が成功するまでは、前回のキャッシュの権限を信じない
  // （確認中・オフラインで取得が止まっている間に、外された営業の取引先名・URL を出し続けないため。取引先の行だけが少し遅れて出る）
  const accessSettled = useSettledFetch(queryClient, crmQueryKeys.accessMine(orgId))
  const accessConfirmed = !isRestoring && !!accessSettled && accessSettled.ok && accessSettled.start > epoch
  // 表示に使う space は、確認できた取得の結果そのものだけにする（楽観更新・遅れて復元された値で差し替わった access では広げない）
  const confirmedAccess = useMemo(
    () => (accessConfirmed ? ((accessSettled?.data as CrmMyAccessRow[] | undefined) ?? NO_ACCESS_ROWS) : NO_ACCESS_ROWS),
    [accessConfirmed, accessSettled]
  )
  // 自分の権限を変えている space（設定の「営業」の節）は、応答待ちの間と、変えたあとの確認し直しが成功するまで伏せる
  const subscribeHolds = useCallback((listener: () => void) => subscribeAccountProjectsStore(queryClient, listener), [queryClient])
  const selfAccessHolds = useSyncExternalStore(
    subscribeHolds,
    () => getSelfAccessHolds(queryClient),
    () => NO_HOLDS
  )
  // 対応表（crm_account_projects）は RLS（app_can_read_crm）で読める行だけが返る。チェックの行は管理者なら役割が client/vendor に変わっても読めるため、
  // 出すのは、きっかけ（epoch）より後に始まって成功した対応表の取得の結果だけにする（キャッシュの行・取得中・失敗中は出さない）。きっかけごとに取り直す
  const { rows } = useCrmAccountProjectsByProject(orgId, projectSpaceId, { enabled: access.length > 0, confirmAfter: isRestoring ? null : epoch })
  // 出すのは、今のチェックで読める営業の space の行だけ。対応表はメモリのキャッシュを返し続けるため（取り直しが失敗しても残る）、
  // 同じセッションでチェックを外された営業の取引先名・リンクが残らないよう、最新のチェックで絞る。
  // チェックの取り直しが失敗している間は、前回の rows が残っていても信じず何も出さない（次に取れたら出る）
  const mine = useMemo(
    () =>
      accessError || !accessConfirmed
        ? []
        : rows.filter(
            (r) =>
              r.projectSpaceId === projectSpaceId &&
              selectMyAccess(confirmedAccess, r.spaceId).canRead &&
              !isSelfAccessHeld(selfAccessHolds.get(r.spaceId), accessSettled)
          ),
    [rows, confirmedAccess, accessError, accessConfirmed, projectSpaceId, selfAccessHolds, accessSettled]
  )
  if (mine.length === 0) return null
  return (
    <>
      {mine.map((r) => {
        const href = accountPagePath(orgId, r.spaceId, r.accountId)
        return (
          <SubNavItem
            key={r.id}
            href={href}
            icon={<Buildings />}
            label={`取引先: ${r.accountName || '（名前なし）'}`}
            active={isActive(href, false)}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
        )
      })}
    </>
  )
}

/**
 * 「顧客（横断）」の入口（事務所の節）。許可リストの組織で、チェックのある space（この組織・アーカイブしていない）が
 * 2 つ以上ある人にだけ出す。画面（顧客（横断））の対象と同じ数え方。
 * 1 つだけなら、その space の「営業」で足りるため出さない。読み込み中は出さない。
 */
function CrmCrossNavItem({
  orgId,
  pathname,
  collapsed,
  isActive,
  onNavigate,
}: {
  orgId: string
  pathname: string
  collapsed: boolean
  isActive: (href: string, defaultActive: boolean) => boolean
  onNavigate?: (href: string) => void
}) {
  const { rows, isPending } = useCrmAccessMine(orgId)
  const spaceIds = useMemo(() => rows.map((r) => r.space_id), [rows])
  // 2 つ未満なら数えるまでもない（space の名前も取りに行かない）
  const { info } = useCrmCrossSpaces(orgId, spaceIds, !isPending && rows.length >= 2)
  if (isPending || !info) return null
  if (spaceIds.filter((id) => info.get(id)?.ok).length < 2) return null
  const href = `/${orgId}/crm/accounts`
  return (
    <NavItem
      href={href}
      icon={<Buildings />}
      label="顧客（横断）"
      tooltip="チェックのあるプロジェクトの顧客を、会社ごとにまとめて見る"
      active={isActive(href, pathname === href)}
      collapsed={collapsed}
      onNavigate={onNavigate}
    />
  )
}

function UserMenu({ collapsed, hydrated }: { collapsed?: boolean; hydrated: boolean }) {
  const { user, loading } = useCurrentUser()
  const [isOpen, setIsOpen] = useState(false)

  const handleLogout = useCallback(async () => {
    await signOutAndLeave({ to: '/login' })
  }, [])

  // Escape key handler
  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setIsOpen(false)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isOpen])

  // hydrated になるまでは、キャッシュに既にユーザー情報があってもサーバーと同じ
  // 読み込み中表示にする（React #418対策。詳細は useHydrated 参照）
  if (!hydrated || loading) {
    return (
      <div className={`${collapsed ? 'px-1.5' : 'px-3'} py-3 pb-4 border-t border-gray-200`}>
        <div className={`flex items-center ${collapsed ? 'justify-center' : 'gap-2'} px-2 py-2`}>
          <div className="w-7 h-7 rounded-full bg-gray-200 animate-pulse flex-shrink-0" />
          {!collapsed && (
            <div className="flex-1">
              <div className="h-3 w-20 bg-gray-200 rounded animate-pulse" />
            </div>
          )}
        </div>
      </div>
    )
  }

  if (!user) {
    return (
      <div className={`${collapsed ? 'px-1.5' : 'px-3'} py-3 pb-4 border-t border-gray-200`}>
        <Link
          href="/login"
          className={`flex items-center ${collapsed ? 'justify-center' : 'gap-2'} px-2 py-2 rounded hover:bg-gray-200/60 text-gray-600 transition-colors`}
          title={collapsed ? 'ログイン' : undefined}
        >
          <User className="text-lg flex-shrink-0" />
          {!collapsed && <span className="text-sm">ログイン</span>}
        </Link>
      </div>
    )
  }

  const userName = user.user_metadata?.name || user.email?.split('@')[0] || 'ユーザー'
  const userInitial = userName.charAt(0).toUpperCase()

  return (
    <div className={`${collapsed ? 'px-1.5' : 'px-3'} py-3 pb-4 border-t border-gray-200 relative`}>
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className={`w-full flex items-center ${collapsed ? 'justify-center' : 'gap-2'} px-2 py-2 rounded hover:bg-gray-200/60 transition-colors group`}
        title={collapsed ? userName : undefined}
      >
        <div className="w-7 h-7 rounded-full bg-gradient-to-br from-indigo-500 to-purple-600 text-white flex items-center justify-center text-xs font-medium shadow-sm flex-shrink-0">
          {userInitial}
        </div>
        {!collapsed && (
          <>
            <div className="flex-1 text-left min-w-0">
              <div className="text-sm font-medium text-gray-900 truncate">{userName}</div>
              <div className="text-[10px] text-gray-500 truncate">{user.email}</div>
            </div>
            <CaretUp
              className={`text-gray-400 text-xs transition-transform ${isOpen ? '' : 'rotate-180'}`}
              weight="bold"
            />
          </>
        )}
      </button>

      {isOpen && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setIsOpen(false)}
          />
          <div className={`absolute bottom-full mb-1 bg-surface border border-gray-200 rounded-lg shadow-lg py-1 z-50 ${
            collapsed ? 'left-0 w-48' : 'left-3 right-3'
          }`}>
            <Link
              href="/settings/account"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <GearSix className="text-base text-gray-500" />
              アカウント設定
            </Link>
            <Link
              href="/settings/preferences"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <Sliders className="text-base text-gray-500" />
              環境設定
            </Link>
            <Link
              href="/settings/notifications"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <Bell className="text-base text-gray-500" />
              通知設定
            </Link>
            <Link
              href="/settings/integrations"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <PlugsConnected className="text-base text-gray-500" />
              個人の外部連携
            </Link>
            <Link
              href="/settings/api-keys"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <Key className="text-base text-gray-500" />
              APIキー管理
            </Link>
            <Link
              href="/settings/connections"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <Plug className="text-base text-gray-500" />
              外部チャットとの接続
            </Link>
            <Link
              href="/docs/manual/internal"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <BookOpen className="text-base text-gray-500" />
              マニュアル
            </Link>
            <hr className="my-1 border-gray-100" />
            <button
              type="button"
              onClick={handleLogout}
              className="w-full flex items-center gap-2 px-3 py-2 text-sm text-red-600 hover:bg-red-50 transition-colors"
            >
              <SignOut className="text-base" />
              ログアウト
            </button>
          </div>
        </>
      )}
    </div>
  )
}

/** 左ナビ下部の常設ヘルプ導線。操作ガイド再表示・用語ガイド・使い方マニュアルへの単一の入口。 */
function HelpMenu({ collapsed }: { collapsed?: boolean }) {
  const [isOpen, setIsOpen] = useState(false)

  useEffect(() => {
    if (!isOpen) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        setIsOpen(false)
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [isOpen])

  return (
    <div className={`${collapsed ? 'px-1.5' : 'px-3'} py-1 relative`}>
      <button
        type="button"
        onClick={() => setIsOpen((prev) => !prev)}
        data-testid="leftnav-help-button"
        className={`flex items-center ${
          collapsed ? 'justify-center w-full' : 'gap-2'
        } px-2 py-1.5 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-200/60 transition-colors w-full`}
        title={collapsed ? 'ヘルプ' : undefined}
        aria-label="ヘルプ"
        aria-expanded={isOpen}
      >
        <Question className="text-lg" weight="bold" />
        {!collapsed && <span className="text-xs">ヘルプ</span>}
      </button>

      {isOpen && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setIsOpen(false)} />
          <div
            className={`absolute bottom-full mb-1 bg-surface border border-gray-200 rounded-lg shadow-lg py-1 z-50 ${
              collapsed ? 'left-0 w-56' : 'left-3 right-3'
            }`}
          >
            <button
              type="button"
              onClick={() => {
                void (async () => {
                  await resetInternalOnboarding()
                  setIsOpen(false)
                  window.location.reload()
                })()
              }}
              className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <Lifebuoy className="text-base text-gray-500" />
              操作ガイドを再表示
            </button>
            <button
              type="button"
              onClick={() => {
                void (async () => {
                  await resetSetupChecklist()
                  setIsOpen(false)
                  window.location.reload()
                })()
              }}
              className="w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <Lifebuoy className="text-base text-gray-500" />
              はじめての設定を再表示
            </button>
            <Link
              href="/help#glossary"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <BookOpen className="text-base text-gray-500" />
              用語ガイド
            </Link>
            <Link
              href="/help"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <Question className="text-base text-gray-500" />
              使い方マニュアル
            </Link>
            <div className="my-1 border-t border-gray-100" />
            <Link
              href="/shindan"
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <ChartBar className="text-base text-gray-500" />
              タスク滞留診断（無料）
            </Link>
            <Link
              href="/task6"
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => setIsOpen(false)}
              className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
            >
              <BookOpen className="text-base text-gray-500" />
              学びのメディア TASK6
            </Link>
          </div>
        </>
      )}
    </div>
  )
}

/** グループヘッダー（リネーム・削除・並替メニュー付き） */
function SpaceGroupHeader({
  group,
  isCollapsed,
  onToggle,
  onRename,
  onDelete,
  onMoveUp,
  onMoveDown,
  isFirst,
  isLast,
  ungroupedSpaces,
  onAddSpace,
}: {
  group: SpaceGroupItem
  isCollapsed: boolean
  onToggle: () => void
  onRename: (name: string) => void
  onDelete: () => void
  onMoveUp: () => void
  onMoveDown: () => void
  isFirst: boolean
  isLast: boolean
  ungroupedSpaces?: UserSpace[]
  onAddSpace?: (spaceId: string) => void
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameName, setRenameName] = useState(group.name)
  const menuBtnRef = useRef<HTMLButtonElement>(null)
  const [menuPos, setMenuPos] = useState<{ top: number; right: number } | null>(null)

  const openMenu = useCallback(() => {
    if (menuBtnRef.current) {
      const rect = menuBtnRef.current.getBoundingClientRect()
      setMenuPos({ top: rect.bottom + 2, right: window.innerWidth - rect.right })
    }
    setMenuOpen(true)
  }, [])

  return (
    <div className="flex items-center group/header">
      {renaming ? (
        <div className="flex-1 flex items-center gap-1 px-1">
          <input
            type="text"
            value={renameName}
            onChange={(e) => setRenameName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && renameName.trim()) {
                onRename(renameName.trim())
                setRenaming(false)
              }
              if (e.key === 'Escape') {
                setRenameName(group.name)
                setRenaming(false)
              }
            }}
            onBlur={() => {
              if (renameName.trim() && renameName.trim() !== group.name) {
                onRename(renameName.trim())
              }
              setRenaming(false)
            }}
            className="flex-1 px-1.5 py-0.5 text-[11px] font-medium text-gray-600 bg-surface border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-indigo-300"
            autoFocus
          />
        </div>
      ) : (
        <button
          type="button"
          onClick={onToggle}
          className="flex-1 px-2 py-1 text-[11px] font-medium text-gray-400 hover:text-gray-600 flex items-center gap-1 transition-colors"
        >
          {isCollapsed ? (
            <CaretRight weight="bold" className="text-[9px]" />
          ) : (
            <CaretDown weight="bold" className="text-[9px]" />
          )}
          <span className="truncate">{group.name}</span>
        </button>
      )}

      {!renaming && (
        <div>
          <button
            ref={menuBtnRef}
            type="button"
            onClick={() => menuOpen ? setMenuOpen(false) : openMenu()}
            className="p-0.5 rounded text-gray-300 hover:text-gray-500 opacity-0 group-hover/header:opacity-100 focus:opacity-100 transition-opacity"
          >
            <DotsThree weight="bold" className="text-sm" />
          </button>

          {menuOpen && menuPos && (
            <>
              <div className="fixed inset-0 z-40" onClick={() => setMenuOpen(false)} />
              <div
                className="fixed bg-surface border border-gray-200 rounded-lg shadow-lg py-1 z-50 w-44"
                style={{ top: menuPos.top, right: menuPos.right }}
              >
                <button
                  type="button"
                  onClick={() => { setRenaming(true); setMenuOpen(false) }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 hover:bg-gray-50"
                >
                  <Pencil className="text-sm text-gray-400" />
                  名前を変更
                </button>
                {ungroupedSpaces && ungroupedSpaces.length > 0 && onAddSpace && (
                  <>
                    <div className="px-3 py-1 text-[10px] font-medium text-gray-400 mt-1">
                      プロジェクトを追加
                    </div>
                    {ungroupedSpaces.map((space) => (
                      <button
                        key={space.id}
                        type="button"
                        onClick={() => { onAddSpace(space.id); setMenuOpen(false) }}
                        className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 hover:bg-gray-50"
                      >
                        <Planet weight="fill" className="text-sm text-indigo-500" />
                        <span className="truncate">{space.name}</span>
                      </button>
                    ))}
                    <hr className="my-1 border-gray-100" />
                  </>
                )}
                {!isFirst && (
                  <button
                    type="button"
                    onClick={() => { onMoveUp(); setMenuOpen(false) }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 hover:bg-gray-50"
                  >
                    <ArrowUp className="text-sm text-gray-400" />
                    上に移動
                  </button>
                )}
                {!isLast && (
                  <button
                    type="button"
                    onClick={() => { onMoveDown(); setMenuOpen(false) }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-gray-700 hover:bg-gray-50"
                  >
                    <ArrowDown className="text-sm text-gray-400" />
                    下に移動
                  </button>
                )}
                <hr className="my-1 border-gray-100" />
                <button
                  type="button"
                  onClick={() => { onDelete(); setMenuOpen(false) }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-xs text-red-600 hover:bg-red-50"
                >
                  <Trash className="text-sm" />
                  削除
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  )
}

/** スペースのグループ移動メニュー */
function SpaceMoveMenu({
  groups,
  currentGroupId,
  onMove,
}: {
  groups: SpaceGroupItem[]
  currentGroupId: string | null
  onMove: (groupId: string | null) => void
}) {
  const [open, setOpen] = useState(false)
  const btnRef = useRef<HTMLButtonElement>(null)
  const [menuPos, setMenuPos] = useState<{ top: number; right: number } | null>(null)

  const openMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    if (btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect()
      setMenuPos({ top: rect.bottom + 2, right: window.innerWidth - rect.right })
    }
    setOpen(true)
  }, [])

  return (
    <div>
      <button
        ref={btnRef}
        type="button"
        onClick={open ? () => setOpen(false) : openMenu}
        className="p-0.5 rounded text-gray-300 hover:text-gray-500 opacity-0 group-hover:opacity-100 transition-opacity"
        title="グループを変更"
      >
        <FolderSimple className="text-sm" />
      </button>

      {open && menuPos && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div
            className="fixed bg-surface border border-gray-200 rounded-lg shadow-lg py-1 z-50 w-40"
            style={{ top: menuPos.top, right: menuPos.right }}
          >
            <div className="px-3 py-1 text-[10px] font-medium text-gray-400 uppercase">
              グループ変更
            </div>
            <button
              type="button"
              onClick={() => { onMove(null); setOpen(false) }}
              className={`w-full flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-gray-50 ${
                currentGroupId === null ? 'text-gray-900 font-medium' : 'text-gray-600'
              }`}
            >
              なし
              {currentGroupId === null && <Check className="text-xs ml-auto" weight="bold" />}
            </button>
            {groups.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => { onMove(g.id); setOpen(false) }}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-gray-50 ${
                  currentGroupId === g.id ? 'text-gray-900 font-medium' : 'text-gray-600'
                }`}
              >
                <span className="truncate">{g.name}</span>
                {currentGroupId === g.id && <Check className="text-xs ml-auto" weight="bold" />}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}

/** 個別スペースのナビゲーションアイテム（展開可能） */
function SpaceNavItem({
  space,
  orgId,
  isExpanded,
  pathname,
  searchParams,
  collapsed,
  isActive,
  onNavigate,
  isArchived,
  groups,
  onMoveToGroup,
}: {
  space: UserSpace
  orgId: string
  isExpanded: boolean
  pathname: string
  searchParams: ReturnType<typeof useSearchParams>
  collapsed: boolean
  isActive: (href: string, defaultActive: boolean) => boolean
  onNavigate?: (href: string) => void
  isArchived?: boolean
  groups?: SpaceGroupItem[]
  onMoveToGroup?: (spaceId: string, groupId: string | null) => void
}) {
  const basePath = `/${orgId}/project/${space.id}`

  return (
    <div>
      {/* Space root */}
      <div className="flex items-center group">
        <Link
          href={basePath}
          onClick={() => onNavigate?.(basePath)}
          className={`flex-1 min-w-0 px-2 py-2 rounded cursor-pointer flex items-center ${
            collapsed ? 'justify-center' : 'gap-2.5'
          } transition-colors ${
            isArchived ? 'opacity-50' : ''
          } ${
            isExpanded
              ? 'text-gray-900 bg-gray-200/60'
              : 'text-gray-600 hover:bg-gray-200/50'
          }`}
          title={collapsed ? space.name : undefined}
        >
          <div className="w-5 h-5 2xl:w-6 2xl:h-6 rounded bg-indigo-600 text-white flex items-center justify-center text-xs 2xl:text-sm shadow-sm flex-shrink-0">
            <Planet weight="fill" />
          </div>
          {!collapsed && (
            <>
              <TruncatedText className="text-sm 2xl:text-base">{space.name}</TruncatedText>
              {isExpanded ? (
                <CaretDown weight="fill" className="text-[10px] 2xl:text-xs ml-auto text-gray-400" />
              ) : (
                <CaretRight weight="fill" className="text-[10px] 2xl:text-xs ml-auto text-gray-400 opacity-0 group-hover:opacity-100 transition-opacity" />
              )}
            </>
          )}
        </Link>
        {!collapsed && groups && groups.length > 0 && onMoveToGroup && (
          <SpaceMoveMenu
            groups={groups}
            currentGroupId={space.groupId}
            onMove={(groupId) => onMoveToGroup(space.id, groupId)}
          />
        )}
      </div>

      {/* Sub-nav（展開時のみ） */}
      {isExpanded && (
        <div className={collapsed ? 'space-y-0.5' : 'pl-2 mt-0.5 space-y-0.5 border-l border-gray-200 ml-4'}>
          <SubNavItem
            href={`${basePath}/dashboard`}
            icon={<ChartBar />}
            label="ダッシュボード"
            active={isActive(`${basePath}/dashboard`, pathname.includes(`/project/${space.id}/dashboard`))}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
          <SubNavItem
            href={basePath}
            icon={<Copy />}
            label="すべてのタスク"
            active={isActive(basePath, pathname === basePath && searchParams.get('filter') !== 'client_wait')}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
          <SubNavItem
            href={`${basePath}?filter=client_wait`}
            icon={<ChatCircleText />}
            label="クライアント確認待ち"
            active={isActive(`${basePath}?filter=client_wait`, pathname === basePath && searchParams.get('filter') === 'client_wait')}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
          <SubNavItem
            href={`${basePath}/meetings`}
            icon={<Notebook />}
            label="会議・議事録"
            active={isActive(`${basePath}/meetings`, pathname.includes(`/project/${space.id}/meetings`))}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
          <SubNavItem
            href={`${basePath}/wiki`}
            icon={<BookOpen />}
            label="Wiki"
            active={isActive(`${basePath}/wiki`, pathname.includes(`/project/${space.id}/wiki`))}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
          {isCrmEnabledForOrg(orgId) && (
            <CrmSubNavItem
              orgId={orgId}
              spaceId={space.id}
              basePath={basePath}
              pathname={pathname}
              collapsed={collapsed}
              isActive={isActive}
              onNavigate={onNavigate}
            />
          )}
          {isCrmEnabledForOrg(orgId) && (
            <CrmAccountLinkNavItems
              orgId={orgId}
              projectSpaceId={space.id}
              collapsed={collapsed}
              isActive={isActive}
              onNavigate={onNavigate}
            />
          )}
          <SubNavItem
            href={`${basePath}/files`}
            icon={<FolderOpen />}
            label="ファイル"
            active={isActive(`${basePath}/files`, pathname.includes(`/project/${space.id}/files`))}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
          <SubNavItem
            href={`${basePath}/views/gantt`}
            icon={<SquaresFour />}
            label="ガントチャート"
            active={isActive(`${basePath}/views/gantt`, pathname.includes(`/project/${space.id}/views`))}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
          <SubNavItem
            href={`${basePath}/settings`}
            icon={<Gear />}
            label="設定"
            active={isActive(`${basePath}/settings`, pathname.includes(`/project/${space.id}/settings`))}
            collapsed={collapsed}
            onNavigate={onNavigate}
          />
        </div>
      )}
    </div>
  )
}

/** 組織アイコンに入れる1文字（w-5 の枠に2文字は収まらない）。Array.from で絵文字を途中で割らない */
function orgInitialOf(name: string | null | undefined): string {
  const first = Array.from(name?.trim() ?? '')[0]
  return first ? first.toUpperCase() : '-'
}

export const LeftNav = memo(function LeftNav() {
  const pathname = usePathname()
  const params = useParams<{ orgId?: string }>()
  const searchParams = useSearchParams()
  const router = useRouter()
  const [collapsed, setCollapsed] = useState(false)
  const { activeOrgId, activeOrgName, orgs, switchOrg } = useContext(ActiveOrgContext)
  const [isOrgSwitcherOpen, setIsOrgSwitcherOpen] = useState(false)

  // ハイドレーション完了（サーバーと同じ表示から、ブラウザの実際の値への切替）が
  // 済んだかどうか。キャッシュ(react-query の永続化)・localStorage 由来の表示は
  // これが true になるまでサーバーと同じ表示にしておく（React #418対策）
  const hydrated = useHydrated()

  const match = pathname.match(new RegExp('^/([^/]+)/project/([^/?]+)'))
  const spaceId = match?.[2] ?? undefined
  const hasProjectRoute = !!match
  // 組織IDは、URLに [orgId] を含む画面（/project・/secretary）では必ずURL側を使う
  // （サーバー・ブラウザで同じ値になるため）。URLに組織IDが無い画面（/my・/inbox等）
  // では、hydration が済むまで選択中の組織(activeOrgId)を使わない。ActiveOrgProvider
  // もhydrationが済むまではcookieの組織IDを使わないが、ここでも念のため、hydration
  // が済むまではactiveOrgIdを使わず「事務所／秘書」の段の有無をサーバーと合わせる
  const routeOrgId = typeof params?.orgId === 'string' ? params.orgId : undefined
  const orgId = routeOrgId ?? (hydrated ? activeOrgId : null) ?? ''
  const { count: rawInboxCount } = useUnreadNotificationCount()
  // hydration前はサーバーと同じ「バッジ無し」にする（キャッシュに既に未読があっても）
  const inboxCount = hydrated ? rawInboxCount : undefined
  const [isSpaceCreateOpen, setIsSpaceCreateOpen] = useState(false)

  // 動的スペースリスト（アーカイブ含む）。hydration前はサーバーと同じ「空」にする
  const {
    spaces: rawAllSpaces,
    isPending: spacesPending,
    isLoadingError: spacesLoadingError,
    refetch: refetchSpaces,
  } = useUserSpaces({ includeArchived: true })
  const allSpaces = hydrated ? rawAllSpaces : EMPTY_SPACES
  // hydration前・読み込み中はどちらも allSpaces が空になるが、この2つを区別しないと
  // 読み込み中にも「プロジェクトがありません」が一瞬出てしまう。読み込み中は骨組みを
  // 出し、「プロジェクトがありません」は読み込みが終わって本当に0件のときだけ出す
  const spacesLoading = !hydrated || spacesPending
  const [showArchived, setShowArchived] = useState(false)

  // グループ管理。hydration前はサーバーと同じ「空」にする
  const {
    groups: rawGroups,
    createGroup,
    renameGroup,
    deleteGroup,
    reorderGroups,
    moveSpaceToGroup,
  } = useSpaceGroups(orgId)
  const groups = hydrated ? rawGroups : EMPTY_GROUPS
  // hydration前は groups 自体が空(EMPTY_GROUPS)でグループヘッダーごと描画されないため、
  // 折りたたみ状態を lazy useState の初期値で localStorage から読んでも表示は食い違わない
  // （グループが実際に描かれるのは hydration 後のみ）
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => getCollapsedGroups())
  const [isCreatingGroup, setIsCreatingGroup] = useState(false)
  const [newGroupName, setNewGroupName] = useState('')

  const toggleGroup = useCallback((groupId: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) {
        next.delete(groupId)
      } else {
        next.add(groupId)
      }
      saveCollapsedGroups(next)
      return next
    })
  }, [])

  // スペースの分類（useMemo で安定化）
  const { activeSpaces, archivedSpaces, groupedSpaces, ungroupedSpaces } = useMemo(() => {
    const active = allSpaces.filter((s) => s.orgId === orgId && s.archivedAt === null)
    const archived = allSpaces.filter((s) => s.orgId === orgId && s.archivedAt !== null)

    const grouped = new Map<string | null, UserSpace[]>()
    for (const space of active) {
      const key = space.groupId
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key)!.push(space)
    }
    for (const [, spaces] of grouped) {
      spaces.sort((a, b) => a.sortOrder - b.sortOrder)
    }
    const ungrouped = grouped.get(null) ?? []

    return { activeSpaces: active, archivedSpaces: archived, groupedSpaces: grouped, ungroupedSpaces: ungrouped }
  }, [allSpaces, orgId])

  // ── Optimistic Navigation: クリック時に即座にアクティブ状態を切り替える ──
  const [pendingHref, setPendingHref] = useState<string | null>(null)

  // 実際のナビゲーション完了時にリセット
  // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing optimistic state with actual navigation
  useEffect(() => { setPendingHref(null) }, [pathname, searchParams])

  /** pendingHrefがセットされている場合はそちらで判定、なければ従来のactive判定 */
  const isActive = useCallback((href: string, defaultActive: boolean) => {
    if (pendingHref !== null) return href === pendingHref
    return defaultActive
  }, [pendingHref])

  // 組織名(activeOrgName)は所属組織一覧(react-query のキャッシュ)から引く値なので、
  // hydration前はサーバーと同じ「未設定」にしておく
  const effectiveOrgName = hydrated ? activeOrgName : null
  const orgInitial = orgInitialOf(effectiveOrgName)
  const orgDisplayName = effectiveOrgName ?? '組織未設定'

  // 受信トレイ・マイタスクなどプロジェクト外の画面へ移っても、最後に開いていたプロジェクトは
  // 開いたままにする（URLのプロジェクトIDだけで判定していたため、移った瞬間に閉じていた）。
  // hydration が済むまでは localStorage 由来の値を使わない（サーバーと同じ表示にする・React #418）
  // プロジェクトを開いている間は localStorage に覚えるだけにして、表示に使う state は動かさない
  // （動かすと、プロジェクトを切り替えるたびに左メニュー全体を余計に描き直すことになる）。
  // 覚えた値を表示に取り込むのは、プロジェクト外の画面に来たときだけでよい
  const [lastSpaces, setLastSpaces] = useState<Record<string, string>>(() => getLastSpaces())
  useEffect(() => {
    if (!orgId) return
    if (spaceId) {
      saveLastSpace(orgId, spaceId)
      return
    }
    const saved = getLastSpaces()
    // eslint-disable-next-line react-hooks/set-state-in-effect -- localStorage（外部ストア）との同期
    setLastSpaces((prev) => (prev[orgId] === saved[orgId] ? prev : saved))
  }, [orgId, spaceId])
  const expandedSpaceId = spaceId ?? (hydrated ? lastSpaces[orgId] : undefined)

  // spaceId はURLから取得、なければ最初のアクティブスペース
  const effectiveSpaceId = spaceId ?? activeSpaces[0]?.id
  const projectBasePath = effectiveSpaceId ? `/${orgId}/project/${effectiveSpaceId}` : null

  // Restore collapsed state from localStorage
  useEffect(() => {
    const saved = localStorage.getItem(STORAGE_KEY)
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncing with external storage (localStorage)
    if (saved === 'true') setCollapsed(true)
  }, [])

  // Keyboard shortcut: Cmd/Ctrl + \
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault()
        setCollapsed(prev => {
          const next = !prev
          localStorage.setItem(STORAGE_KEY, String(next))
          return next
        })
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [])

  const toggleCollapsed = useCallback(() => {
    setCollapsed(prev => {
      const next = !prev
      localStorage.setItem(STORAGE_KEY, String(next))
      return next
    })
  }, [])

  const handleQuickCreate = useCallback(() => {
    if (hasProjectRoute && projectBasePath) {
      router.push(`${projectBasePath}?create=1`)
    } else {
      // Outside project context: open global create on My Tasks page
      router.push('/my?create=1')
    }
  }, [hasProjectRoute, projectBasePath, router])

  // Global keyboard shortcut: C to open task creation
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Skip during IME composition or key repeat
      if (e.isComposing || e.repeat) return
      // Skip when typing in input fields, textareas, selects, or contentEditable
      const tag = (e.target as HTMLElement)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      if ((e.target as HTMLElement)?.isContentEditable) return
      // Skip when modifier keys are held (allow Cmd+C, Ctrl+C, etc.)
      if (e.metaKey || e.ctrlKey || e.altKey) return

      if (e.key === 'c' || e.key === 'C') {
        e.preventDefault()
        handleQuickCreate()
      }
    }
    document.addEventListener('keydown', handleKeyDown)
    return () => document.removeEventListener('keydown', handleKeyDown)
  }, [handleQuickCreate])

  const handleSpaceCreated = (newSpaceId: string) => {
    // 一覧は5分キャッシュなので、取り直さないと作ったプロジェクトが左メニューに出ない。
    // 出ないと作り直されて同じ名前のプロジェクトが2つできる（2026-10-30 に本番で発生）
    void refetchSpaces()
    router.push(`/${orgId}/project/${newSpaceId}`)
  }

  return (
    <aside
      className={`${
        collapsed ? 'w-16' : 'w-[240px] 2xl:w-[280px]'
      } bg-gray-50 border-r border-gray-200 flex flex-col flex-shrink-0 select-none z-20 transition-[width] duration-200 ease-[cubic-bezier(0.2,0,0,1)]`}
    >
      {/* Workspace + Quick Create */}
      <div className={`h-12 flex items-center ${collapsed ? 'px-2 justify-center' : 'px-3'} gap-2 mt-1 relative`}>
        <button
          type="button"
          onClick={() => setIsOrgSwitcherOpen(!isOrgSwitcherOpen)}
          data-testid="leftnav-workspace"
          className={`flex items-center gap-2 ${collapsed ? 'p-1.5' : 'px-2 py-1.5'} rounded hover:bg-gray-200/60 cursor-pointer transition-colors group relative`}
          title={collapsed ? orgDisplayName : undefined}
        >
          <div className="w-5 h-5 2xl:w-6 2xl:h-6 bg-orange-600 rounded flex items-center justify-center text-white text-[10px] 2xl:text-xs font-bold shadow-sm flex-shrink-0">
            {orgInitial}
          </div>
          {!collapsed && (
            <>
              <TruncatedText className="font-medium text-gray-900 text-sm 2xl:text-base max-w-[130px]">
                {orgDisplayName}
              </TruncatedText>
              <CaretDown
                weight="bold"
                className={`text-gray-400 text-[10px] 2xl:text-xs group-hover:text-gray-600 transition-transform ${isOrgSwitcherOpen ? 'rotate-180' : ''}`}
              />
            </>
          )}
        </button>
        {!collapsed && (
          <button
            type="button"
            onClick={handleQuickCreate}
            data-testid="leftnav-quick-create"
            className="p-1.5 2xl:p-2 text-gray-500 hover:text-gray-900 hover:bg-gray-200/60 rounded transition-colors"
            title="新規作成 (C)"
          >
            <PencilSimpleLine className="text-xl 2xl:text-2xl" weight="bold" />
          </button>
        )}

        {/* Org Menu Dropdown */}
        {isOrgSwitcherOpen && (
          <>
            <div
              className="fixed inset-0 z-40"
              onClick={() => setIsOrgSwitcherOpen(false)}
            />
            <div className={`absolute top-full mt-1 bg-surface border border-gray-200 rounded-lg shadow-lg py-1 z-50 ${
              collapsed ? 'left-0 w-56' : 'left-3 right-3'
            }`}>
              {/* Org switcher (multi-org only) */}
              {orgs.length > 1 && (
                <>
                  <div className="px-3 py-1.5 text-[10px] font-medium text-gray-400 uppercase tracking-wider">
                    組織を切替
                  </div>
                  {orgs.map(org => (
                    <button
                      key={org.orgId}
                      type="button"
                      onClick={() => {
                        switchOrg(org.orgId)
                        setIsOrgSwitcherOpen(false)
                        router.push('/inbox')
                      }}
                      className={`w-full flex items-center gap-2.5 px-3 py-2 text-sm transition-colors ${
                        org.orgId === activeOrgId
                          ? 'text-gray-900 bg-gray-50'
                          : 'text-gray-600 hover:bg-gray-50'
                      }`}
                    >
                      <div className="w-5 h-5 bg-orange-600 rounded flex items-center justify-center text-white text-[9px] font-bold flex-shrink-0">
                        {orgInitialOf(org.orgName)}
                      </div>
                      <TruncatedText className="flex-1 text-left">{org.orgName}</TruncatedText>
                      {org.orgId === activeOrgId && (
                        <Check className="text-gray-900 text-sm flex-shrink-0" weight="bold" />
                      )}
                    </button>
                  ))}
                  <hr className="my-1 border-gray-100" />
                </>
              )}
              {/* Org settings links */}
              <Link
                href="/settings/organization"
                onClick={() => setIsOrgSwitcherOpen(false)}
                className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
              >
                <Gear className="text-base text-gray-500" />
                組織設定
              </Link>
              <Link
                href="/settings/members"
                onClick={() => setIsOrgSwitcherOpen(false)}
                className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
              >
                <User className="text-base text-gray-500" />
                メンバー管理
              </Link>
              <Link
                href="/settings/billing"
                onClick={() => setIsOrgSwitcherOpen(false)}
                className="flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors"
              >
                <Key className="text-base text-gray-500" />
                プランと請求
              </Link>
            </div>
          </>
        )}
      </div>

      {/* Nav Items */}
      <div className={`flex-1 overflow-y-auto ${collapsed ? 'px-1.5' : 'px-2'} space-y-6 pt-2 hide-scrollbar`}>
        {/* Personal */}
        <div>
          {!collapsed && (
            <div className="px-2 text-[10px] 2xl:text-xs font-medium text-gray-500 mb-1.5">
              個人
            </div>
          )}
          <div className="space-y-0.5">
            <NavItem
              href="/inbox"
              icon={<Tray />}
              label="受信トレイ"
              tooltip="承認・修正依頼・ボールの受け渡しなど、対応が必要な通知"
              badge={inboxCount}
              active={isActive('/inbox', pathname === '/inbox')}
              collapsed={collapsed}
              onNavigate={setPendingHref}
            />
            <NavItem
              href="/my"
              icon={<Target />}
              label="マイタスク"
              tooltip="自分が担当者になっているタスク"
              active={isActive('/my', pathname === '/my')}
              collapsed={collapsed}
              onNavigate={setPendingHref}
            />
          </div>
        </div>

        {/* 事務所（org単位。space非依存） */}
        {orgId && (
          <div>
            {!collapsed && (
              <div className="px-2 text-[10px] 2xl:text-xs font-medium text-gray-500 mb-1.5">
                事務所
              </div>
            )}
            <div className="space-y-0.5">
              <NavItem
                href={`/${orgId}/secretary`}
                icon={<Robot />}
                label="秘書"
                tooltip="AI秘書コンソール（LINE連携・会話ログ・送信）"
                active={isActive(`/${orgId}/secretary`, pathname === `/${orgId}/secretary`)}
                collapsed={collapsed}
                onNavigate={setPendingHref}
              />
              {isCrmEnabledForOrg(orgId) && (
                <CrmCrossNavItem
                  orgId={orgId}
                  pathname={pathname}
                  collapsed={collapsed}
                  isActive={isActive}
                  onNavigate={setPendingHref}
                />
              )}
            </div>
          </div>
        )}

        {/* Project */}
        <div>
          {!collapsed && (
            <div className="px-2 text-[10px] 2xl:text-xs font-medium text-gray-500 mb-1.5 flex items-center justify-between">
              <span>プロジェクト</span>
              <div className="flex items-center gap-0.5">
                <button
                  type="button"
                  onClick={() => setIsCreatingGroup(true)}
                  className="p-0.5 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-200/60 transition-colors"
                  title="新しいグループ"
                >
                  <FolderSimple className="text-sm" weight="bold" />
                </button>
                <button
                  type="button"
                  onClick={() => setIsSpaceCreateOpen(true)}
                  className="p-0.5 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-200/60 transition-colors"
                  title="新しいプロジェクト"
                >
                  <Plus className="text-sm" weight="bold" />
                </button>
              </div>
            </div>
          )}

          {/* グループ作成インライン入力 */}
          {isCreatingGroup && !collapsed && (
            <div className="px-2 mb-1">
              <input
                type="text"
                value={newGroupName}
                onChange={(e) => setNewGroupName(e.target.value)}
                onKeyDown={async (e) => {
                  if (e.key === 'Enter' && newGroupName.trim()) {
                    try {
                      await createGroup(newGroupName.trim())
                      toast.success('グループを作成しました')
                    } catch {
                      toast.error('グループの作成に失敗しました')
                    }
                    setNewGroupName('')
                    setIsCreatingGroup(false)
                  }
                  if (e.key === 'Escape') {
                    setNewGroupName('')
                    setIsCreatingGroup(false)
                  }
                }}
                onBlur={() => {
                  setNewGroupName('')
                  setIsCreatingGroup(false)
                }}
                placeholder="グループ名..."
                className="w-full px-2 py-1 text-[11px] text-gray-700 bg-surface border border-gray-300 rounded focus:outline-none focus:ring-1 focus:ring-indigo-300"
                autoFocus
              />
            </div>
          )}

          <div className="space-y-1">
            {/* グループごとのスペース */}
            {groups.map((group, groupIndex) => {
              const spacesInGroup = groupedSpaces.get(group.id) ?? []
              const isGroupCollapsed = collapsedGroups.has(group.id)

              return (
                <div key={group.id}>
                  {!collapsed && (
                    <SpaceGroupHeader
                      group={group}
                      isCollapsed={isGroupCollapsed}
                      onToggle={() => toggleGroup(group.id)}
                      onRename={async (name) => {
                        try {
                          await renameGroup(group.id, name)
                        } catch {
                          toast.error('名前の変更に失敗しました')
                        }
                      }}
                      onDelete={async () => {
                        try {
                          await deleteGroup(group.id)
                          toast.success('グループを削除しました')
                        } catch {
                          toast.error('グループの削除に失敗しました')
                        }
                      }}
                      onMoveUp={async () => {
                        if (groupIndex === 0) return
                        const ids = groups.map((g) => g.id)
                        ;[ids[groupIndex - 1], ids[groupIndex]] = [ids[groupIndex], ids[groupIndex - 1]]
                        try {
                          await reorderGroups(ids)
                        } catch {
                          toast.error('並び替えに失敗しました')
                        }
                      }}
                      onMoveDown={async () => {
                        if (groupIndex === groups.length - 1) return
                        const ids = groups.map((g) => g.id)
                        ;[ids[groupIndex], ids[groupIndex + 1]] = [ids[groupIndex + 1], ids[groupIndex]]
                        try {
                          await reorderGroups(ids)
                        } catch {
                          toast.error('並び替えに失敗しました')
                        }
                      }}
                      isFirst={groupIndex === 0}
                      isLast={groupIndex === groups.length - 1}
                      ungroupedSpaces={ungroupedSpaces}
                      onAddSpace={async (spaceId) => {
                        try {
                          await moveSpaceToGroup(spaceId, group.id)
                          toast.success('プロジェクトを追加しました')
                        } catch {
                          toast.error('プロジェクトの追加に失敗しました')
                        }
                      }}
                    />
                  )}
                  {!isGroupCollapsed && (
                    <div className="space-y-0.5">
                      {/* キャッシュが無い最初の読み込みで、グループの取得がプロジェクト一覧
                          より先に終わると、読み込み中でも一瞬「プロジェクトなし」が出てしまう
                          ため、読み込み中は出さない（一覧側の骨組みで表現する）。一覧の取得が
                          一度も成功しないまま失敗したときも、実際はあるかもしれないので出さない
                          （一覧側の「読み込めませんでした」に任せる） */}
                      {spacesInGroup.length === 0 && !collapsed && !spacesLoading && !spacesLoadingError && (
                        <div className="px-4 py-1.5 text-[11px] text-gray-300 italic">
                          プロジェクトなし
                        </div>
                      )}
                      {spacesInGroup.map((space) => (
                        <SpaceNavItem
                          key={space.id}
                          space={space}
                          orgId={orgId}
                          isExpanded={space.id === expandedSpaceId}
                          pathname={pathname}
                          searchParams={searchParams}
                          collapsed={collapsed}
                          isActive={isActive}
                          onNavigate={setPendingHref}
                          groups={groups}
                          onMoveToGroup={moveSpaceToGroup}
                        />
                      ))}
                    </div>
                  )}
                </div>
              )
            })}

            {/* 未所属スペース（グループがある場合は「その他」ヘッダ付き） */}
            {ungroupedSpaces.length > 0 && (
              <div>
                {groups.length > 0 && !collapsed && (
                  <div className="px-2 py-1 text-[11px] font-medium text-gray-400">
                    その他
                  </div>
                )}
                <div className="space-y-0.5">
                  {ungroupedSpaces.map((space) => (
                    <SpaceNavItem
                      key={space.id}
                      space={space}
                      orgId={orgId}
                      isExpanded={space.id === expandedSpaceId}
                      pathname={pathname}
                      searchParams={searchParams}
                      collapsed={collapsed}
                      isActive={isActive}
                      onNavigate={setPendingHref}
                      groups={groups}
                      onMoveToGroup={moveSpaceToGroup}
                    />
                  ))}
                </div>
              </div>
            )}

            {/* アーカイブ済みトグル */}
            {archivedSpaces.length > 0 && !collapsed && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => setShowArchived(!showArchived)}
                  className="w-full px-2 py-1.5 text-[11px] text-gray-400 hover:text-gray-600 flex items-center gap-1.5 transition-colors"
                >
                  {showArchived ? (
                    <CaretDown weight="bold" className="text-[10px]" />
                  ) : (
                    <CaretRight weight="bold" className="text-[10px]" />
                  )}
                  アーカイブ済み ({archivedSpaces.length})
                </button>
                {showArchived && (
                  <div className="space-y-0.5 mt-0.5">
                    {archivedSpaces.map((space) => (
                      <SpaceNavItem
                        key={space.id}
                        space={space}
                        orgId={orgId}
                        isExpanded={space.id === expandedSpaceId}
                        pathname={pathname}
                        searchParams={searchParams}
                        collapsed={collapsed}
                        isActive={isActive}
                        onNavigate={setPendingHref}
                        isArchived
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {activeSpaces.length === 0 && !collapsed && spacesLoading && (
              <div className="space-y-0.5" aria-hidden="true" data-testid="leftnav-spaces-skeleton">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="px-2 py-2 flex items-center gap-2.5">
                    <div className="w-5 h-5 rounded bg-gray-200 animate-pulse flex-shrink-0" />
                    <div className="h-3 flex-1 max-w-[70%] bg-gray-200 rounded animate-pulse" />
                  </div>
                ))}
              </div>
            )}

            {/* 一度も取得できないまま失敗した場合。0件と決め打ちして「プロジェクトを作成」を
                出すと、実際にはあるプロジェクトを作り直させてしまう恐れがあるため、
                失敗のときは0件表示より優先して再読み込みの案内を出す */}
            {activeSpaces.length === 0 && !collapsed && !spacesLoading && spacesLoadingError && (
              <div className="px-2 py-3 text-center">
                <p className="text-xs text-gray-400 mb-2">プロジェクトを読み込めませんでした</p>
                <button
                  type="button"
                  onClick={() => void refetchSpaces()}
                  className="text-xs text-indigo-500 hover:text-indigo-700 transition-colors"
                >
                  再読み込み
                </button>
              </div>
            )}

            {activeSpaces.length === 0 && !collapsed && !spacesLoading && !spacesLoadingError && (
              <div className="px-2 py-3 text-center">
                <p className="text-xs text-gray-400 mb-2">プロジェクトがありません</p>
                <button
                  type="button"
                  onClick={() => setIsSpaceCreateOpen(true)}
                  className="text-xs text-indigo-500 hover:text-indigo-700 transition-colors"
                >
                  プロジェクトを作成
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Help menu - fixed above the collapse toggle */}
      <HelpMenu collapsed={collapsed} />

      {/* Collapse toggle - fixed above user menu */}
      <div className={`${collapsed ? 'px-1.5' : 'px-3'} py-1`}>
        <button
          type="button"
          onClick={toggleCollapsed}
          className={`flex items-center ${
            collapsed ? 'justify-center w-full' : 'gap-2'
          } px-2 py-1.5 rounded text-gray-400 hover:text-gray-600 hover:bg-gray-200/60 transition-colors w-full`}
          title={collapsed ? 'サイドバーを展開 (⌘\\)' : undefined}
          aria-label={collapsed ? 'サイドバーを展開' : 'サイドバーを折りたたむ'}
        >
          {collapsed ? (
            <CaretRight className="text-lg" weight="bold" />
          ) : (
            <>
              <CaretLeft className="text-lg" weight="bold" />
              <span className="text-xs text-gray-400">折りたたむ</span>
            </>
          )}
        </button>
      </div>

      {/* User Menu at bottom */}
      <UserMenu collapsed={collapsed} hydrated={hydrated} />

      {/* Space Create Sheet */}
      <SpaceCreateSheet
        isOpen={isSpaceCreateOpen}
        onClose={() => setIsSpaceCreateOpen(false)}
        orgId={orgId}
        onCreated={handleSpaceCreated}
      />
    </aside>
  )
})
