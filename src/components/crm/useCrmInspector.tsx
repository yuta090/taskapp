'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useInspector } from '@/components/layout/AppShell'
import { AccountInspector } from '@/components/crm/AccountInspector'
import { ContactInspector } from '@/components/crm/ContactInspector'
import { LeadInspector } from '@/components/crm/LeadInspector'
import { OpportunityInspector } from '@/components/crm/OpportunityInspector'
import { ActivityInspector, type ActivityRelated } from '@/components/crm/ActivityInspector'
import type { ActivitySectionData } from '@/components/crm/ActivitySection'
import { offerNextTodo } from '@/components/crm/offerNextTodo'
import type { CustomFieldsSectionData } from '@/components/crm/CustomFieldsSection'
import type { AccountProjectsSectionData } from '@/components/crm/AccountProjectsSection'
import { useCrmPermissions } from '@/lib/hooks/useCrmPermissions'
import { useCrmAccessMine, selectMyAccess } from '@/lib/hooks/useCrmAccess'
import { useCrmAccounts, useCrmAccountById } from '@/lib/hooks/useCrmAccounts'
import { useCrmActivities } from '@/lib/hooks/useCrmActivities'
import { useCrmTaskStatuses } from '@/lib/hooks/useCrmTaskStatuses'
import { useCrmContacts } from '@/lib/hooks/useCrmContacts'
import { useCrmCustomFieldDefs } from '@/lib/hooks/useCrmCustomFieldDefs'
import { useCrmCustomFieldValue } from '@/lib/hooks/useCrmCustomFieldValue'
import { useCrmOpportunityContactRoles } from '@/lib/hooks/useCrmOpportunityContactRoles'
import { useCrmAccountProjects } from '@/lib/hooks/useCrmAccountProjects'
import { useUserSpaces } from '@/lib/hooks/useUserSpaces'
import { useCrmLeads } from '@/lib/hooks/useCrmLeads'
import { useCrmLeadStatuses } from '@/lib/hooks/useCrmLeadStatuses'
import { defaultEventRange } from '@/lib/crm/activityFields'
import { NEXT_TODO_SUBJECT } from '@/lib/crm/nextTodo'
import { convertErrorMessage } from '@/lib/crm/leadFields'
import { sortCustomFieldDefs, type CustomFieldSobject } from '@/lib/crm/customFields'
import { linkableProjects, linkRejectedMessage, projectNameOf } from '@/lib/crm/accountProjects'
import { useCrmOpportunities } from '@/lib/hooks/useCrmOpportunities'
import { useCrmOpportunityStages } from '@/lib/hooks/useCrmOpportunityStages'
import { useCrmOwners } from '@/lib/hooks/useCrmOwners'
import type { CrmActivity, CrmActivityUpdate, CrmAccountUpdate, CrmContactUpdate, CrmLeadUpdate, CrmOpportunityUpdate } from '@/types/database'

export interface CrmRecordRef {
  kind: 'account' | 'contact' | 'opportunity' | 'activity' | 'lead'
  id: string
}

const keyOf = (ref: CrmRecordRef | null) => (ref ? `${ref.kind}:${ref.id}` : '')

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

/** 商談がある取引先を消そうとしたときの DB の拒否（外部キー違反） */
function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23503'
}

interface Nav {
  /** 一覧で選ばれている行（keyOf）。別の行が選ばれたら、この移動の記録は捨てる */
  base: string
  /** 戻り先（古い順）。いちばん後ろが「← 〇〇」の行き先 */
  trail: CrmRecordRef[]
  current: CrmRecordRef
}

interface Params {
  orgId: string
  spaceId: string
  /** 一覧で選ばれている行 */
  selection: CrmRecordRef | null
  /** Inspector を閉じる（一覧の選択を外す） */
  onClose: () => void
  /** リードの画面で「取引開始済みも」を付けているとき true（取引開始済みのリードも読んで、Inspector で開けるようにする） */
  includeConvertedLeads?: boolean
}

/**
 * 営業の右の Inspector（400px）を、取引先・責任者・商談・ToDo の画面で共通に出す。
 * - 一覧で選んだ行を出す。取引先 ⇄ 責任者・商談の行き来は、画面を移らずに Inspector の中身だけ切り替える
 *   （戻り先は自分で持つ。history.back() には頼らない）
 * - 取引先の「責任者」「商談」と、取引先・責任者・商談の「活動」の節は、それぞれの全件キャッシュから絞る（行ごとに取りに行かない）。
 *   何も選んでいない間は責任者・商談・活動を読まない（取引先ページを開いただけで全件を取りに行かない）
 * - 画面を離れるときは Inspector を空にする
 */
export function useCrmInspector({ orgId, spaceId, selection: selectionProp, onClose: onCloseProp, includeConvertedLeads = false }: Params) {
  const { setInspector } = useInspector()

  // 呼び出し側が毎回新しい値を渡しても、Inspector を作り直さないよう、中身が同じなら同じ参照にする
  const selKind = selectionProp?.kind
  const selId = selectionProp?.id
  const selection = useMemo<CrmRecordRef | null>(() => (selKind && selId ? { kind: selKind, id: selId } : null), [selKind, selId])
  const onCloseRef = useRef(onCloseProp)
  useEffect(() => {
    onCloseRef.current = onCloseProp
  })
  const onClose = useCallback(() => onCloseRef.current(), [])

  const { meId, canManage } = useCrmPermissions(orgId, spaceId)
  const { rows: mineRows } = useCrmAccessMine(orgId)
  const { canWrite } = selectMyAccess(mineRows, spaceId)
  const baseKey = keyOf(selection)
  const [nav, setNav] = useState<Nav | null>(null)
  // 別の行が選ばれたら、移動の記録を捨てる（描画中に直す定石。effect は使わない）
  if (nav && nav.base !== baseKey) setNav(null)

  const current = nav ? nav.current : selection
  const trail = nav ? nav.trail : []

  // 今出しているパネルと、通ってきたパネル（戻るボタンの名前に使う）の種類だけ読む。
  // 責任者のパネルで商談の全件を、商談のパネルで責任者の全件を取りに行かない
  const shownKinds = new Set<CrmRecordRef['kind']>([...(current ? [current.kind] : []), ...trail.map((r) => r.kind)])
  // 活動のパネルは関連先（商談・取引先・責任者）の名前を出すので、その全件も読む
  // リードのパネルは活動を使わない（活動の欄を付けるときに lead を足す）
  const needActivities =
    shownKinds.has('account') || shownKinds.has('contact') || shownKinds.has('opportunity') || shownKinds.has('activity')
  const needLeads = shownKinds.has('lead')
  // 商談のパネルは責任者の名前と、追加の候補（同じ取引先の責任者）を出すので、責任者の全件も読む
  const needContacts =
    shownKinds.has('account') || shownKinds.has('contact') || shownKinds.has('activity') || shownKinds.has('opportunity')
  const needOpportunities = shownKinds.has('account') || shownKinds.has('opportunity') || shownKinds.has('activity')
  const { accounts, isPending: accountsPending, updateAccount, archiveAccount, deleteAccount } = useCrmAccounts({ spaceId, orgId, meId })
  // LeftNav の「取引先: 〇〇」から開く取引先は、全件の一覧（上限 5,000 件）に入りきらないことがある。
  // 一覧が読めたあとも無い取引先だけ、営業の space と id で 1 件読む（読み取り専用で出す）
  const missingAccountId =
    current?.kind === 'account' && !accountsPending && !accounts.some((a) => a.id === current.id) ? current.id : ''
  const { account: outsideListAccount } = useCrmAccountById(spaceId, missingAccountId)
  const { contacts, createContact, updateContact, deleteContact } = useCrmContacts({ spaceId, orgId, meId, enabled: needContacts })
  // 商談の責任者は、今開いている商談 1 件の分だけ読む（商談を開くまで・ほかのパネルの間は読まない）
  const openOpportunityId = current?.kind === 'opportunity' ? current.id : ''
  const {
    roles: contactRoles,
    isPending: contactRolesPending,
    addRole,
    setRole,
    setPrimary,
    removeRole,
  } = useCrmOpportunityContactRoles({ spaceId, orgId, opportunityId: openOpportunityId, meId, enabled: openOpportunityId !== '' })
  const { opportunities, createOpportunity, updateOpportunity, deleteOpportunity } = useCrmOpportunities({
    spaceId,
    orgId,
    meId,
    enabled: needOpportunities,
  })
  // 取引先に結んだプロジェクトは、今開いている取引先（商談なら、その商談の取引先）の分だけ読む。何も開いていない間は読まない
  const openOpportunityAccountId =
    current?.kind === 'opportunity' ? (opportunities.find((o) => o.id === current.id)?.account_id ?? '') : ''
  const projectsAccountId = current?.kind === 'account' ? current.id : openOpportunityAccountId
  const {
    links: projectLinks,
    pendingIds: projectPendingIds,
    isPending: projectLinksPending,
    isLoadingError: projectLinksLoadingError,
    refetch: refetchProjectLinks,
    isCheckingCandidates: projectCandidatesChecking,
    isCandidatesCheckFailed: projectCandidatesCheckFailed,
    recheckCandidates,
    unlinkedProject,
    isRelinking: projectRelinking,
    readUnlinkedProject,
    discardUnlinked,
    linkProject,
    unlinkProject,
    createProjectAndLink,
  } = useCrmAccountProjects({ spaceId, orgId, accountId: projectsAccountId, meId, enabled: projectsAccountId !== '' })
  // プロジェクトの名前と、結べるプロジェクトは、LeftNav が読んでいる space の一覧（同じキャッシュ）から引く。新しく読まない
  const { spaces: userSpaces } = useUserSpaces({ includeArchived: true })
  // 商談の更新（フェーズを変えたときの確度）は、フェーズ一覧を手元のキャッシュから読む。先に読み込んでおく
  const { stages } = useCrmOpportunityStages({ spaceId, enabled: needOpportunities })
  // リードのパネルを出すときだけ、リードとリード状況を読む（一覧が読んでいれば同じキャッシュで、取り直さない）
  const { leads, convertedLeads, updateLead, deleteLead, convertLead } = useCrmLeads({
    spaceId,
    orgId,
    meId,
    enabled: needLeads,
    includeConverted: includeConvertedLeads,
  })
  const { statuses: leadStatuses } = useCrmLeadStatuses({ spaceId, enabled: needLeads })
  const stageLabels = useMemo(() => new Map(stages.map((s) => [s.api_name, s.label])), [stages])
  // 活動のパネルを出すときは、未完了の一覧も読む（全件は作った新しい順 10,000 件までなので、古い未完了の ToDo を開けるように。
  // ToDo タブが読んでいれば同じキャッシュで、取り直さない）
  const {
    activities,
    isPending: activitiesPending,
    isLoadingError: activitiesLoadingError,
    openActivities,
    openPending,
    openLoadingError,
    openTruncated,
    createTodo,
    createEvent,
    updateActivity,
    deleteActivity,
  } = useCrmActivities({
    spaceId,
    orgId,
    meId,
    enabled: needActivities,
    withOpen: shownKinds.has('activity'),
  })
  // 作った活動。全件の一覧が読めていない間（読み込み中・取り直しの失敗）は、一覧に無くてもこれで開く
  // （作った直後に右のパネルが消えて、保存できたかが分からなくなるのを防ぐ）
  const [createdActivity, setCreatedActivity] = useState<CrmActivity | null>(null)
  const { statuses: taskStatuses, statusLabels: taskStatusLabels } = useCrmTaskStatuses({ spaceId, enabled: needActivities })
  const { owners } = useCrmOwners({ spaceId, orgId, meId })
  // 「その他の項目」（カスタム項目）。Inspector を開いている間だけ定義を読む（一覧を開いただけでは読まない）
  const { defs: customFieldDefs, isPending: customFieldDefsPending } = useCrmCustomFieldDefs({ spaceId, enabled: current !== null })
  const saveCustomFieldValue = useCrmCustomFieldValue({ spaceId })

  const currentKey = keyOf(current)
  const backTarget = trail.length > 0 ? trail[trail.length - 1] : null

  const go = useCallback(
    (target: CrmRecordRef) => {
      if (!selection) return
      setNav((prev) => {
        const base = keyOf(selection)
        const live = prev && prev.base === base ? prev : { base, trail: [], current: selection }
        // すでに通ってきた画面へ行くときは、積まずにそこへ戻る（取引先 → 責任者 → 同じ取引先、で往復を積まない）
        const seen = live.trail.findIndex((r) => keyOf(r) === keyOf(target))
        if (seen >= 0) return { base, trail: live.trail.slice(0, seen), current: live.trail[seen] }
        if (keyOf(live.current) === keyOf(target)) return live
        return { base, trail: [...live.trail, live.current], current: target }
      })
    },
    [selection]
  )

  const back = useCallback(() => {
    setNav((prev) => {
      if (!prev || prev.trail.length === 0) return prev
      return { ...prev, trail: prev.trail.slice(0, -1), current: prev.trail[prev.trail.length - 1] }
    })
  }, [])

  const close = useCallback(() => {
    setNav(null)
    onClose()
  }, [onClose])

  // 削除のあと: 戻り先があればそこへ、無ければ閉じる
  const afterDelete = useCallback(() => {
    if (backTarget) back()
    else close()
  }, [backTarget, back, close])

  // Inspector（右の 400px）
  useEffect(() => {
    if (!current) {
      setInspector(null)
      return
    }

    const nameOf = (ref: CrmRecordRef): string =>
      (ref.kind === 'account'
        ? accounts.find((a) => a.id === ref.id)?.name
        : ref.kind === 'contact'
          ? contacts.find((c) => c.id === ref.id)?.name
          : ref.kind === 'activity'
            ? (activities.find((a) => a.id === ref.id) ?? openActivities.find((a) => a.id === ref.id))?.subject
            : ref.kind === 'lead'
              ? (leads.find((l) => l.id === ref.id) ?? convertedLeads.find((l) => l.id === ref.id))?.name
              : opportunities.find((o) => o.id === ref.id)?.name) ?? ''
    const backProp = backTarget ? { label: nameOf(backTarget), onBack: back } : undefined
    // 「活動」の節: 関連先の活動を手元の全件から絞り、「＋」で作った ToDo はそのまま開く
    const activitySectionFor = (
      matches: (a: (typeof activities)[number]) => boolean,
      relation: { what_account_id?: string; what_opportunity_id?: string; who_contact_id?: string }
    ): ActivitySectionData => ({
      activities: activities.filter(matches),
      loading: activitiesPending,
      loadError: activitiesLoadingError,
      statusLabels: taskStatusLabels,
      onOpen: (activityId) => go({ kind: 'activity', id: activityId }),
      onCreate: async (subject) => {
        try {
          const created = await createTodo({ subject, owner_id: meId, ...relation })
          setCreatedActivity(created)
          go({ kind: 'activity', id: created.id })
        } catch (err) {
          toast.error(errorText(err, 'ToDo を作れませんでした'))
        }
      },
      // 開始は次の正時・終了はその 1 時間後（端末の時刻）。作ったあと活動の Inspector で直せる
      onCreateEvent: async (subject) => {
        try {
          const created = await createEvent({ subject, owner_id: meId, ...defaultEventRange(), ...relation })
          setCreatedActivity(created)
          go({ kind: 'activity', id: created.id })
        } catch (err) {
          toast.error(errorText(err, '行動を作れませんでした'))
        }
      },
    })

    // 「その他の項目」の節: 定義がまだ読めていない間は出さない（案内が一瞬出るのを避ける）
    const customFieldsSectionFor = (
      sobject: CustomFieldSobject,
      rowId: string,
      values: unknown
    ): CustomFieldsSectionData | undefined =>
      customFieldDefsPending
        ? undefined
        : {
            defs: sortCustomFieldDefs(customFieldDefs.filter((d) => d.sobject === sobject)),
            values,
            canManage,
            settingsHref: `/${orgId}/project/${spaceId}/settings`,
            onSave: async (apiName, value) => {
              const result = await saveCustomFieldValue(sobject, rowId, apiName, value)
              return result.ok ? null : result.message
            },
          }

    // 「プロジェクト」の節: 結んだプロジェクトを、手元の space の一覧から名前にして出す（自分の一覧に無いものは名前を伏せる）
    const projectsSectionFor = (extra: Pick<AccountProjectsSectionData, 'onLink' | 'onUnlink' | 'create'>): AccountProjectsSectionData => ({
      items: projectLinks.map((l) => {
        const known = userSpaces.some((s) => s.id === l.project_space_id)
        return {
          id: l.id,
          name: projectNameOf(userSpaces, l.project_space_id),
          href: known ? `/${orgId}/project/${l.project_space_id}` : null,
          pending: projectPendingIds.has(l.id),
        }
      }),
      isPending: projectLinksPending,
      isLoadingError: projectLinksLoadingError,
      onReload: () => void refetchProjectLinks(),
      candidates: linkableProjects(userSpaces, {
        orgId,
        salesSpaceId: spaceId,
        linkedSpaceIds: projectLinks.map((l) => l.project_space_id),
      }).map((s) => ({ id: s.id, name: s.name })),
      ...extra,
    })

    if (current.kind === 'account') {
      const listed = accounts.find((a) => a.id === current.id)
      const account = listed ?? outsideListAccount
      if (!account) {
        setInspector(null)
        return
      }
      // 一覧の外から 1 件だけ読んだ取引先は、手元の一覧に無いので編集・削除は出さない
      const readOnly = !listed
      const id = account.id
      setInspector(
        <AccountInspector
          key={`account:${id}`}
          account={account}
          owners={owners}
          canEdit={canWrite && !readOnly}
          canDelete={canWrite && canManage && !readOnly}
          contacts={contacts.filter((c) => c.account_id === id)}
          onOpenContact={(contactId) => go({ kind: 'contact', id: contactId })}
          opportunities={opportunities.filter((o) => o.account_id === id)}
          projectsSection={projectsSectionFor({
            onLink: async (projectSpaceId) => {
              try {
                await linkProject(projectSpaceId)
              } catch (err) {
                toast.error(errorText(err, 'プロジェクトを結べませんでした'))
              }
            },
            onUnlink: async (linkId) => {
              try {
                await unlinkProject(linkId)
              } catch (err) {
                toast.error(errorText(err, '外せませんでした'))
              }
            },
          })}
          activitySection={activitySectionFor((a) => a.account_id === id, { what_account_id: id })}
          customFieldsSection={customFieldsSectionFor('Account', id, account.custom_fields)}
          stageLabels={stageLabels}
          onOpenOpportunity={(opportunityId) => go({ kind: 'opportunity', id: opportunityId })}
          onCreateOpportunity={async (name) => {
            try {
              // 取引先を引き継ぐ。担当は作った本人。フェーズ・完了予定日は既定
              const created = await createOpportunity({ name, account_id: id, owner_id: meId })
              go({ kind: 'opportunity', id: created.id })
            } catch (err) {
              toast.error(errorText(err, '商談を作れませんでした'))
            }
          }}
          onCreateContact={async (lastName) => {
            try {
              // 取引先を引き継ぐ。担当は作った本人
              const created = await createContact({ last_name: lastName, account_id: id, owner_id: meId })
              go({ kind: 'contact', id: created.id })
            } catch (err) {
              toast.error(errorText(err, '責任者を作れませんでした'))
            }
          }}
          back={backProp}
          onUpdate={async (patch: CrmAccountUpdate) => {
            try {
              await updateAccount(id, patch)
            } catch (err) {
              toast.error(errorText(err, '保存できませんでした'))
            }
          }}
          onArchive={async (archived) => {
            try {
              await archiveAccount(id, archived)
            } catch (err) {
              toast.error(errorText(err, 'アーカイブを変えられませんでした'))
            }
          }}
          onDelete={async () => {
            try {
              await deleteAccount(id)
              afterDelete()
            } catch (err) {
              toast.error(
                isForeignKeyViolation(err)
                  ? '商談がある取引先は削除できません。先に商談を消すか、別の取引先へ付け替えてください'
                  : errorText(err, '削除できませんでした')
              )
            }
          }}
          onClose={close}
        />
      )
      return
    }

    if (current.kind === 'opportunity') {
      const opportunity = opportunities.find((o) => o.id === current.id)
      if (!opportunity) {
        setInspector(null)
        return
      }
      const id = opportunity.id
      setInspector(
        <OpportunityInspector
          key={`opportunity:${id}`}
          opportunity={opportunity}
          stages={stages}
          accounts={accounts}
          owners={owners}
          canEdit={canWrite}
          canDelete={canWrite && canManage}
          contactRolesSection={{
            roles: contactRoles,
            isPending: contactRolesPending,
            contacts,
            onAdd: async (contactId) => {
              try {
                await addRole(contactId)
              } catch (err) {
                toast.error(errorText(err, '責任者を追加できませんでした'))
              }
            },
            onSetRole: async (roleId, role) => {
              try {
                await setRole(roleId, role)
              } catch (err) {
                toast.error(errorText(err, '保存できませんでした'))
              }
            },
            onSetPrimary: async (roleId, isPrimary) => {
              try {
                await setPrimary(roleId, isPrimary)
              } catch (err) {
                toast.error(errorText(err, '保存できませんでした'))
              }
            },
            onRemove: async (roleId) => {
              try {
                await removeRole(roleId)
              } catch (err) {
                toast.error(errorText(err, '外せませんでした'))
              }
            },
            onOpenContact: (contactId) => go({ kind: 'contact', id: contactId }),
          }}
          projectsSection={projectsSectionFor({
            create: {
              accountId: opportunity.account_id,
              initialName: opportunity.name,
              disabledReason: !opportunity.account_id
                ? '取引先を決めると、プロジェクトを作れます'
                : projectCandidatesChecking
                  ? projectCandidatesCheckFailed
                    ? 'プロジェクトの候補を確認できませんでした。確認できると、もう一度作れます'
                    : 'プロジェクトの候補を確認しています。確認できると、もう一度作れます'
                  : null,
              onRecheck: projectCandidatesChecking && projectCandidatesCheckFailed ? () => void recheckCandidates() : undefined,
              relink: unlinkedProject,
              getRelink: readUnlinkedProject,
              relinkPending: projectRelinking,
              onCreate: async (name, resume) => {
                const result = await createProjectAndLink(name, resume)
                if (result.ok) return null
                if (!result.createdProject) return result.message
                // 結び直しが DB に断られたときは、その理由（取りやめれば作り直せる）を出す
                return { message: result.linkRejected ? linkRejectedMessage(result.createdProject.name, result.linkRejectedCode) : result.message, created: result.createdProject }
              },
              onDiscard: discardUnlinked,
            },
          })}
          activitySection={activitySectionFor((a) => a.what_opportunity_id === id, { what_opportunity_id: id })}
          customFieldsSection={customFieldsSectionFor('Opportunity', id, opportunity.custom_fields)}
          back={backProp}
          onOpenAccount={(accountId) => go({ kind: 'account', id: accountId })}
          onUpdate={async (patch: CrmOpportunityUpdate) => {
            try {
              await updateOpportunity(id, patch)
            } catch (err) {
              toast.error(errorText(err, '保存できませんでした'))
            }
          }}
          onDelete={async () => {
            try {
              await deleteOpportunity(id)
              afterDelete()
            } catch (err) {
              toast.error(errorText(err, '削除できませんでした'))
            }
          }}
          onClose={close}
        />
      )
      return
    }

    if (current.kind === 'activity') {
      const listUnreliable = activitiesPending || activitiesLoadingError
      const activity =
        activities.find((a) => a.id === current.id) ??
        openActivities.find((a) => a.id === current.id) ??
        (listUnreliable && createdActivity?.id === current.id ? createdActivity : undefined)
      if (!activity) {
        setInspector(null)
        return
      }
      const id = activity.id
      const related: ActivityRelated[] = []
      const relatedOpportunity = activity.what_opportunity_id ? opportunities.find((o) => o.id === activity.what_opportunity_id) : undefined
      if (relatedOpportunity) related.push({ kind: 'opportunity', id: relatedOpportunity.id, name: relatedOpportunity.name })
      // 取引先は、商談・責任者から DB が決めた取引先（account_id）も含めて出す
      const relatedAccount = activity.account_id ? accounts.find((a) => a.id === activity.account_id) : undefined
      if (relatedAccount) related.push({ kind: 'account', id: relatedAccount.id, name: relatedAccount.name })
      const relatedContact = activity.who_contact_id ? contacts.find((c) => c.id === activity.who_contact_id) : undefined
      if (relatedContact) related.push({ kind: 'contact', id: relatedContact.id, name: relatedContact.name })
      setInspector(
        <ActivityInspector
          key={`activity:${id}`}
          activity={activity}
          statuses={taskStatuses}
          owners={owners}
          related={related}
          customFieldsSection={activity.sobject === 'Task' ? customFieldsSectionFor('Task', id, activity.custom_fields) : undefined}
          canEdit={canWrite}
          canDelete={canWrite}
          back={backProp}
          onOpenRelated={(target) => go(target)}
          onUpdate={async (patch: CrmActivityUpdate) => {
            try {
              await updateActivity(id, patch)
              // 一覧に無い作った活動は、ここで直した中身を持つ（一覧が書き換わらないため）
              setCreatedActivity((c) => (c?.id === id ? ({ ...c, ...patch } as CrmActivity) : c))
            } catch (err) {
              toast.error(errorText(err, '保存できませんでした'))
              return
            }
            // 未完了の ToDo を完了の状況にしたときだけ、次の ToDo を提案する（押すまでは作らない）
            if (activity.sobject !== 'Task' || activity.is_closed || patch.status == null) return
            if (!taskStatuses.find((s) => s.api_name === patch.status)?.is_closed) return
            offerNextTodo({
              completed: { ...activity, is_closed: true },
              open: openActivities,
              openReady: !openPending && !openLoadingError && !openTruncated,
              onCreate: (relation) => {
                createTodo({ subject: NEXT_TODO_SUBJECT, owner_id: meId, ...relation })
                  .then((created) => {
                    setCreatedActivity(created)
                    go({ kind: 'activity', id: created.id })
                  })
                  .catch((err) => toast.error(errorText(err, 'ToDo を作れませんでした')))
              },
            })
          }}
          onDelete={async () => {
            try {
              await deleteActivity(id)
              setCreatedActivity((c) => (c?.id === id ? null : c))
              afterDelete()
            } catch (err) {
              toast.error(errorText(err, '削除できませんでした'))
            }
          }}
          onClose={close}
        />
      )
      return
    }

    if (current.kind === 'lead') {
      const lead = leads.find((l) => l.id === current.id) ?? convertedLeads.find((l) => l.id === current.id)
      if (!lead) {
        setInspector(null)
        return
      }
      const id = lead.id
      setInspector(
        <LeadInspector
          key={`lead:${id}`}
          lead={lead}
          statuses={leadStatuses}
          accounts={accounts}
          owners={owners}
          meId={meId}
          canEdit={canWrite}
          canDelete={canWrite && canManage}
          customFieldsSection={customFieldsSectionFor('Lead', id, lead.custom_fields)}
          back={backProp}
          onOpenAccount={(accountId) => go({ kind: 'account', id: accountId })}
          onOpenContact={(contactId) => go({ kind: 'contact', id: contactId })}
          onOpenOpportunity={(opportunityId) => go({ kind: 'opportunity', id: opportunityId })}
          onUpdate={async (patch: CrmLeadUpdate) => {
            try {
              await updateLead(id, patch)
            } catch (err) {
              toast.error(errorText(err, '保存できませんでした'))
            }
          }}
          onConvert={async (input) => {
            try {
              await convertLead(id, input)
              toast.success('取引を開始しました')
              return true
            } catch (err) {
              toast.error(convertErrorMessage(err))
              return false
            }
          }}
          onDelete={async () => {
            try {
              await deleteLead(id)
              afterDelete()
            } catch (err) {
              toast.error(errorText(err, '削除できませんでした'))
            }
          }}
          onClose={close}
        />
      )
      return
    }

    const contact = contacts.find((c) => c.id === current.id)
    if (!contact) {
      setInspector(null)
      return
    }
    const id = contact.id
    setInspector(
      <ContactInspector
        key={`contact:${id}`}
        contact={contact}
        accounts={accounts}
        owners={owners}
        canEdit={canWrite}
        activitySection={activitySectionFor((a) => a.who_contact_id === id, { who_contact_id: contact.id })}
        customFieldsSection={customFieldsSectionFor('Contact', id, contact.custom_fields)}
        back={backProp}
        onOpenAccount={(accountId) => go({ kind: 'account', id: accountId })}
        onUpdate={async (patch: CrmContactUpdate) => {
          try {
            await updateContact(id, patch)
          } catch (err) {
            toast.error(errorText(err, '保存できませんでした'))
          }
        }}
        onDelete={async () => {
          try {
            await deleteContact(id)
            afterDelete()
          } catch (err) {
            toast.error(errorText(err, '削除できませんでした'))
          }
        }}
        onClose={close}
      />
    )
    // current は currentKey で見る（同じ行の再描画で作り直さない）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    currentKey,
    backTarget,
    accounts,
    outsideListAccount,
    contacts,
    projectLinks,
    projectPendingIds,
    projectLinksPending,
    projectLinksLoadingError,
    refetchProjectLinks,
    projectCandidatesChecking,
    projectCandidatesCheckFailed,
    recheckCandidates,
    unlinkedProject,
    projectRelinking,
    discardUnlinked,
    userSpaces,
    linkProject,
    unlinkProject,
    createProjectAndLink,
    contactRoles,
    addRole,
    setRole,
    setPrimary,
    removeRole,
    opportunities,
    leads,
    convertedLeads,
    leadStatuses,
    activities,
    activitiesPending,
    activitiesLoadingError,
    createdActivity,
    openActivities,
    openPending,
    openLoadingError,
    openTruncated,
    taskStatuses,
    taskStatusLabels,
    stages,
    stageLabels,
    owners,
    customFieldDefs,
    customFieldDefsPending,
    saveCustomFieldValue,
    orgId,
    spaceId,
    canWrite,
    canManage,
    meId,
    go,
    back,
    close,
    afterDelete,
    createContact,
    createOpportunity,
    createTodo,
    createEvent,
    updateActivity,
    deleteActivity,
    updateOpportunity,
    deleteOpportunity,
    updateLead,
    deleteLead,
    convertLead,
    updateAccount,
    archiveAccount,
    deleteAccount,
    updateContact,
    deleteContact,
    setInspector,
  ])

  useEffect(() => () => setInspector(null), [setInspector])
}
