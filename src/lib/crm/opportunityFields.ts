/**
 * 商談の入力まわりの純粋関数（既定値・フェーズの選び方・金額の読み書き）。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 */
import { formatDateToLocalString } from '@/lib/gantt/dateUtils'
import { jstNow } from '@/lib/datetime/jstNow'
import type { CrmOpportunityStage } from '@/types/database'

type StageLike = Pick<CrmOpportunityStage, 'api_name' | 'sort_order' | 'is_active' | 'is_default' | 'default_probability'>

/**
 * 新しい商談の完了予定日の既定（日本の今日から 30 日後）。DB の既定値と同じ。
 * 実行環境が UTC（本番・CI）でも日付がずれないよう jstNow を挟む。
 */
export function defaultCloseDate(now: Date = new Date()): string {
  const d = jstNow(now)
  return formatDateToLocalString(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 30))
}

/** フェーズを並び順（sort_order）で返す。元の配列は変えない */
export function sortedStages<T extends Pick<CrmOpportunityStage, 'sort_order'>>(stages: readonly T[]): T[] {
  return [...stages].sort((a, b) => a.sort_order - b.sort_order)
}

/** 新規の商談の既定のフェーズ。is_default の有効なもの。無ければ先頭の有効なフェーズ。有効なフェーズが無ければ null */
export function defaultStageOf<T extends StageLike>(stages: readonly T[]): T | null {
  const active = sortedStages(stages.filter((s) => s.is_active))
  return active.find((s) => s.is_default) ?? active[0] ?? null
}

/** フェーズの既定の確度（%）。フェーズが見つからなければ null */
export function probabilityFor(stages: readonly Pick<CrmOpportunityStage, 'api_name' | 'default_probability'>[], stageName: string): number | null {
  return stages.find((s) => s.api_name === stageName)?.default_probability ?? null
}

/** 一覧に出す金額。空は空 */
export function formatAmountYen(amount: number | null | undefined): string {
  if (amount == null) return ''
  return `¥${amount.toLocaleString('ja-JP')}`
}

/**
 * 金額の入力欄の値を保存する形にする。
 * 空は null（金額なし）、読めない・マイナス・桁あふれ（numeric(16,2) = 整数 14 桁・小数 2 桁）は undefined（保存しない）。
 * 全角・カンマ・円記号・「円」は許す。
 */
export function parseAmountInput(text: string): number | null | undefined {
  const cleaned = text
    .normalize('NFKC')
    .replace(/[\s,¥円]/g, '')
  if (cleaned === '') return null
  if (!/^\d{1,14}(\.\d{1,2})?$/.test(cleaned)) return undefined
  return Number(cleaned)
}
