'use client'

import { toast } from 'sonner'
import { useCrmCustomFieldDefs } from '@/lib/hooks/useCrmCustomFieldDefs'
import { downloadTextFile } from '@/lib/crm/download'
import { crmExportFileName, toCsv, type CsvLookups } from '@/lib/crm/sf/toCsv'
import type { SfObjectName } from '@/lib/crm/sf/schema'

interface CsvExportButtonProps {
  spaceId: string
  sobject: SfObjectName
  /** いま一覧に出ている行（絞り込み・検索・見方を当てたあとの全件。画面外の行も含む） */
  rows: readonly object[]
  /** 参照先の名前を引く表。押したときに 1 回だけ呼ぶ（描画のたびに表を作らない）。手元の一覧から作り、通信はしない */
  getLookups?: () => CsvLookups
}

/** 一覧の「CSV で書き出す」。見るだけの人にも出す（読める範囲のデータなので） */
export function CsvExportButton({ spaceId, sobject, rows, getLookups }: CsvExportButtonProps) {
  const { defsOf } = useCrmCustomFieldDefs({ spaceId })
  const empty = rows.length === 0

  const exportCsv = () => {
    if (empty) return
    try {
      const text = toCsv(sobject, rows, { defs: defsOf(sobject), lookups: getLookups?.() })
      downloadTextFile(crmExportFileName(sobject, new Date()), text)
    } catch {
      toast.error('CSV を書き出せませんでした')
    }
  }

  return (
    <button
      type="button"
      data-testid="crm-csv-export"
      disabled={empty}
      title={empty ? '書き出す行がありません' : `いま出ている ${rows.length.toLocaleString('ja-JP')} 件を CSV で書き出します`}
      onClick={exportCsv}
      className="h-7 px-2.5 text-xs font-medium rounded-md border bg-surface text-gray-600 border-gray-200 hover:bg-gray-50 transition-colors disabled:opacity-50 disabled:hover:bg-surface"
    >
      CSV で書き出す
    </button>
  )
}
