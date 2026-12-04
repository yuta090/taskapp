import { CalendarX, CircleDashed, Warning } from '@phosphor-icons/react'
import { FOLLOW_UP_ISSUE_LABEL, type FollowUpIssue } from '@/lib/crm/followUp'

const ICON: Record<FollowUpIssue, typeof Warning> = {
  overdue_task: Warning,
  no_next_task: CircleDashed,
  close_date_passed: CalendarX,
}

// 期限切れだけ赤、ほかは橙。色だけに頼らず、アイコンと文言を必ず併記する
const TONE: Record<FollowUpIssue, string> = {
  overdue_task: 'border-red-100 bg-surface text-red-600',
  no_next_task: 'border-orange-100 bg-orange-50 text-orange-ink',
  close_date_passed: 'border-orange-100 bg-orange-50 text-orange-ink',
}

/** 商談の抜け漏れの注意表示（Portal の FollowUpBadges と同じ文言・同じ順） */
export function FollowUpBadges({ issues }: { issues: readonly FollowUpIssue[] }) {
  if (issues.length === 0) return null
  return (
    <ul aria-label="対応の注意点" className="flex min-w-0 items-center gap-1 overflow-hidden">
      {issues.map((i) => {
        const Icon = ICON[i]
        return (
          <li
            key={i}
            title={FOLLOW_UP_ISSUE_LABEL[i]}
            className={`inline-flex flex-shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-2xs font-medium ${TONE[i]}`}
          >
            <Icon aria-hidden />
            {FOLLOW_UP_ISSUE_LABEL[i]}
          </li>
        )
      })}
    </ul>
  )
}
