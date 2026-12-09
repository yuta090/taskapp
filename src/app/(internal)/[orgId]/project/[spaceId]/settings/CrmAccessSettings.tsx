'use client'

import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { CustomFieldDefsSettings } from '@/components/crm/CustomFieldDefsSettings'
import { PicklistSettings } from '@/components/crm/PicklistSettings'
import { SalesforceConnectionSettings } from '@/components/crm/SalesforceConnectionSettings'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useSpaceMembers } from '@/lib/hooks/useSpaceMembers'
import { useOrgMembers } from '@/lib/hooks/useOrgMembers'
import { useCrmSpaceAccess } from '@/lib/hooks/useCrmAccess'
import {
  isCrmCandidateOrgRole,
  levelOf,
  losesOwnWrite,
  nextLevelOnToggleRead,
  nextLevelOnToggleWrite,
  type CrmAccessLevel,
} from '@/lib/crm/access'
import { INTERNAL_SPACE_ROLES } from '@/lib/roles/spaceRoles'

interface CrmAccessSettingsProps {
  orgId: string
  spaceId: string
}

interface Candidate {
  userId: string
  name: string
  /** 名前の横に出す、組織・プロジェクトでの立場（一般のメンバーは出さない） */
  badge: string | null
}

function shortId(userId: string): string {
  return `${userId.slice(0, 8)}…`
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

/**
 * プロジェクト設定の「営業」の節。
 * チェックを付けられる人（組織の owner / admin、社内の space の admin）で、許可リストの組織のときだけ出す。
 * 「見る」「編集」はその場で保存する（保存ボタンは無い）。仕様: docs/spec/CRM_SPEC.md 1-2・3-2
 */
export function CrmAccessSettings({ orgId, spaceId }: CrmAccessSettingsProps) {
  const { enabledForOrg, canManage, meId } = useCrmPermissions(orgId, spaceId)
  if (!enabledForOrg || !canManage) return null
  return <CrmAccessPanel orgId={orgId} spaceId={spaceId} meId={meId} />
}

function CrmAccessPanel({ orgId, spaceId, meId }: { orgId: string; spaceId: string; meId: string | null }) {
  const { members: spaceMembers, isPending: spaceMembersPending } = useSpaceMembers(spaceId)
  const { members: orgMembers, isPending: orgMembersPending, emailByUserId } = useOrgMembers(orgId)
  const { rows, isPending: accessPending, setLevel, enableSpace } = useCrmSpaceAccess({
    spaceId,
    orgId,
    meId,
  })

  // 自分の「編集」を外す前の確認（その行の中に出す。モーダルにしない）
  const [confirming, setConfirming] = useState<{ userId: string; next: CrmAccessLevel } | null>(null)
  const [enabling, setEnabling] = useState(false)

  const levelByUser = useMemo(() => new Map(rows.map((r) => [r.user_id, levelOf(r)])), [rows])

  const orgRoleByUser = useMemo(() => new Map(orgMembers.map((m) => [m.userId, m.role])), [orgMembers])

  // いま社内の人（チェックを付けられる候補）:
  //  - space の役割が admin / editor / viewer の人（client / vendor は入れない）
  //  - 組織の owner / admin（space に行が無くても、付けられる人として並べる）
  const candidates = useMemo<Candidate[]>(() => {
    const list: Candidate[] = []
    const seen = new Set<string>()
    const internalRoles = INTERNAL_SPACE_ROLES as readonly string[]

    const badgeOf = (userId: string, spaceRole: string | null): string | null => {
      const orgRole = orgRoleByUser.get(userId)
      if (orgRole === 'owner') return '組織オーナー'
      if (orgRole === 'admin') return '組織管理者'
      if (spaceRole === 'admin') return 'プロジェクト管理者'
      return null
    }

    for (const m of spaceMembers) {
      if (!internalRoles.includes(m.role)) continue
      const orgRole = orgRoleByUser.get(m.id)
      // 組織の役割が分かっていて、社内でない（client）なら入れない
      if (orgRole != null && !isCrmCandidateOrgRole(orgRole)) continue
      seen.add(m.id)
      list.push({ userId: m.id, name: m.displayName, badge: badgeOf(m.id, m.role) })
    }
    const spaceRoleOf = new Map(spaceMembers.map((m) => [m.id, m.role]))
    for (const om of orgMembers) {
      if (seen.has(om.userId)) continue
      if (om.role !== 'owner' && om.role !== 'admin') continue
      // space の役割が相手先・外注先の人は、組織の役割が owner / admin でも社内には数えない
      const sr = spaceRoleOf.get(om.userId)
      if (sr != null && !internalRoles.includes(sr)) continue
      seen.add(om.userId)
      list.push({
        userId: om.userId,
        name: emailByUserId.get(om.userId) ?? shortId(om.userId),
        badge: badgeOf(om.userId, null),
      })
    }
    return list
  }, [spaceMembers, orgMembers, orgRoleByUser, emailByUserId])

  const candidateIds = useMemo(() => new Set(candidates.map((c) => c.userId)), [candidates])

  // チェックの行はあるが、いまは社内でない人（役割が相手先・外注先に変わった人、組織を外れた人）。
  // 行は消えずに残るので、付けられる人が外せるようにする。
  // 社内かどうかは space と組織の両方の一覧が届いてから決める（届く前に出すと、社内の人まで混ざる）
  const formerRows = useMemo(() => {
    if (spaceMembersPending || orgMembersPending) return []
    return rows.filter((r) => !candidateIds.has(r.user_id))
  }, [rows, candidateIds, spaceMembersPending, orgMembersPending])

  const nameOfFormer = (userId: string): string => {
    const sm = spaceMembers.find((m) => m.id === userId)
    return sm?.displayName ?? emailByUserId.get(userId) ?? shortId(userId)
  }

  const apply = (userId: string, next: CrmAccessLevel) => {
    setConfirming(null)
    setLevel(userId, next).catch((err) => toast.error(errorText(err, 'チェックを変えられませんでした')))
  }

  const request = (userId: string, next: CrmAccessLevel) => {
    const current = levelByUser.get(userId) ?? 'none'
    if (userId === meId && losesOwnWrite(current, next)) {
      setConfirming({ userId, next })
      return
    }
    apply(userId, next)
  }

  const handleEnable = () => {
    setEnabling(true)
    enableSpace()
      .catch((err) => toast.error(errorText(err, '営業機能を使い始められませんでした')))
      .finally(() => setEnabling(false))
  }

  const started = rows.length > 0

  return (
    <div data-testid="crm-access-settings">
      <h2 className="text-base font-semibold text-gray-900">営業</h2>
      <p className="mt-1 text-[13px] text-gray-700">このプロジェクトで営業機能（取引先・商談・リード）を使います。</p>
      <ul className="mt-2 space-y-0.5 text-xs text-gray-500">
        <li>見られるのは、下でチェックを付けた人だけです。</li>
        <li>相手先（クライアント・外注先）には表示されません。</li>
        <li>
          プロジェクトの管理者は、自分にもチェックを付けて営業データを見られます。管理者にする人は、営業データを任せられる人にしてください。
        </li>
      </ul>

      {!started && accessPending ? (
        <div className="mt-5 h-8 w-40 rounded-md bg-gray-100" aria-hidden />
      ) : !started ? (
        <div className="mt-5">
          <button
            type="button"
            onClick={handleEnable}
            disabled={enabling || !meId}
            className="h-8 rounded-md px-3 text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-500 transition-colors disabled:opacity-50"
          >
            営業機能を使い始める
          </button>
          <p className="mt-2 text-xs text-gray-500">押した人に、見る・編集のチェックが付きます。ほかの人は、そのあと下の一覧で付けます。</p>
        </div>
      ) : (
        <>
          <div className="mt-5 border border-gray-200 rounded-lg overflow-hidden">
            <div className="flex items-center px-3 py-2 bg-gray-50 border-b border-gray-200 text-[11px] font-medium text-gray-500">
              <span className="flex-1">メンバー</span>
              <span className="w-14 text-center">見る</span>
              <span className="w-14 text-center">編集</span>
            </div>
            {candidates.map((c) => {
              const level = levelByUser.get(c.userId) ?? 'none'
              const isConfirming = confirming?.userId === c.userId
              return (
                <div
                  key={c.userId}
                  data-testid={`crm-access-row-${c.userId}`}
                  className="border-b border-gray-100 last:border-b-0"
                >
                  <div className="flex items-center px-3 py-2">
                    <span className="flex-1 min-w-0 flex items-center gap-2">
                      <span className="text-[13px] text-gray-900 truncate">{c.name}</span>
                      {c.badge && <span className="text-[11px] text-gray-500 flex-shrink-0">（{c.badge}）</span>}
                    </span>
                    <span className="w-14 flex justify-center">
                      <input
                        type="checkbox"
                        aria-label={`${c.name}を見る`}
                        checked={level !== 'none'}
                        onChange={() => request(c.userId, nextLevelOnToggleRead(level))}
                        className="h-4 w-4 rounded border-gray-300 accent-indigo-600 cursor-pointer"
                      />
                    </span>
                    <span className="w-14 flex justify-center">
                      <input
                        type="checkbox"
                        aria-label={`${c.name}を編集`}
                        checked={level === 'write'}
                        onChange={() => request(c.userId, nextLevelOnToggleWrite(level))}
                        className="h-4 w-4 rounded border-gray-300 accent-indigo-600 cursor-pointer"
                      />
                    </span>
                  </div>
                  {isConfirming && confirming && (
                    <div className="flex items-center gap-2 px-3 py-2 bg-amber-50 border-t border-amber-200 text-xs text-gray-700">
                      <span className="flex-1">
                        自分の「編集」を外すと、自分で付け直すまで営業データを書けなくなります。
                      </span>
                      <button
                        type="button"
                        onClick={() => apply(confirming.userId, confirming.next)}
                        className="h-7 rounded-md px-2.5 text-xs font-medium bg-red-600 text-white hover:bg-red-500 transition-colors"
                      >
                        外す
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirming(null)}
                        className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors"
                      >
                        やめる
                      </button>
                    </div>
                  )}
                </div>
              )
            })}
          </div>

          {formerRows.length > 0 && (
            <div data-testid="crm-access-former" className="mt-5">
              <h3 className="text-[13px] font-medium text-gray-900">社内でなくなった人</h3>
              <p className="mt-0.5 text-xs text-gray-500">
                役割が相手先・外注先に変わった人や、組織を外れた人のチェックです。この人たちは営業データを見られません。不要なら外してください。
              </p>
              <ul className="mt-2 border border-gray-200 rounded-lg divide-y divide-gray-100">
                {formerRows.map((r) => {
                  const name = nameOfFormer(r.user_id)
                  return (
                    <li key={r.user_id} className="flex items-center gap-2 px-3 py-2">
                      <span className="flex-1 min-w-0 text-[13px] text-gray-700 truncate">{name}</span>
                      <span className="text-[11px] text-gray-500">{r.can_write ? '編集' : '見る'}</span>
                      <button
                        type="button"
                        aria-label={`${name}のチェックを外す`}
                        onClick={() => apply(r.user_id, 'none')}
                        className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors"
                      >
                        外す
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          <CustomFieldDefsSettings spaceId={spaceId} canRead={meId != null && (levelByUser.get(meId) ?? 'none') !== 'none'} />
          <PicklistSettings spaceId={spaceId} canRead={meId != null && (levelByUser.get(meId) ?? 'none') !== 'none'} />
          <SalesforceConnectionSettings spaceId={spaceId} canWrite={meId != null && levelByUser.get(meId) === 'write'} />
        </>
      )}
    </div>
  )
}
