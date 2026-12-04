/**
 * リードの入力まわりの純粋関数（状況の選び方・取引の開始の既定値・失敗の文言）。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 判定にリード状況の名前は使わない。状況の属性（既定・取引開始済み）で選ぶ。
 */
import type { CrmLeadStatus } from '@/types/database'

type StatusLike = Pick<CrmLeadStatus, 'api_name' | 'sort_order' | 'is_default' | 'is_converted'>

/** 状況を並び順（sort_order）で返す。元の配列は変えない */
export function sortedLeadStatuses<T extends Pick<CrmLeadStatus, 'sort_order'>>(statuses: readonly T[]): T[] {
  return [...statuses].sort((a, b) => a.sort_order - b.sort_order)
}

/** 新規のリードの既定の状況。is_default のもの。無ければ取引開始済みでない先頭。無ければ null */
export function defaultLeadStatusOf<T extends StatusLike>(statuses: readonly T[]): T | null {
  const sorted = sortedLeadStatuses(statuses)
  return sorted.find((s) => s.is_default) ?? sorted.find((s) => !s.is_converted) ?? null
}

/** 取引開始済みの状況（変換の関数がリードに入れるもの）。無ければ null */
export function convertedLeadStatusOf<T extends StatusLike>(statuses: readonly T[]): T | null {
  return sortedLeadStatuses(statuses).find((s) => s.is_converted) ?? null
}

/** 画面で手で選べる状況。取引開始済みは変換の関数だけが付けられる（DB が手で付けるのを断る）ので除く */
export function switchableLeadStatuses<T extends StatusLike>(statuses: readonly T[]): T[] {
  return sortedLeadStatuses(statuses).filter((s) => !s.is_converted)
}

/** 取引の開始で作る商談の名前の既定（「会社名-」。続きは本人が打つ） */
export function defaultOpportunityNameFor(company: string): string {
  return `${company.trim()}-`
}

const CONVERT_FAILED = '取引を開始できませんでした'

/** 取引の開始（rpc_crm_lead_convert）が失敗したときの文言。エラーコードで分け、22023 だけは原因の文でさらに分ける */
export function convertErrorMessage(err: unknown): string {
  if (typeof err !== 'object' || err === null) return CONVERT_FAILED
  const { code, message } = err as { code?: unknown; message?: unknown }
  const text = typeof message === 'string' ? message : ''
  switch (code) {
    case '22023':
      if (text.includes('owner has no crm access')) return '担当に選んだ人は、この営業のチェックが無いか、社内の人ではありません。別の担当を選んでください'
      if (text.includes('no converted lead status')) return 'リード状況に「取引開始済み」がありません。管理者に確認してください'
      return 'このリードはすでに取引を開始しています。画面を開き直してください'
    case '23503':
      return '選んだ取引先はこのプロジェクトにありません。別のプロジェクトの取引先へは変換できません'
    case '42501':
      return '権限がありません。営業の「編集」のチェックと二要素認証が必要です'
    case 'P0002':
      return 'リードが見つかりません。削除された可能性があります'
    default:
      return CONVERT_FAILED
  }
}

/**
 * 取引開始済みのリードに活動（ToDo）を付けようとして、DB に断られたときの文言（22023）。
 * 別のエラーなら null（呼び出し側の既定の文言を使う）。
 */
export function leadActivityErrorMessage(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null
  if ((err as { code?: unknown }).code !== '22023') return null
  return 'このリードは取引を開始済みのため、活動を付けられません。変換先の責任者か取引先に付けてください'
}
