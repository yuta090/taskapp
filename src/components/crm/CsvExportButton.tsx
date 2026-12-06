'use client'

import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useCrmCustomFieldDefsLoader } from '@/lib/hooks/useCrmCustomFieldDefs'
import { downloadTextFile } from '@/lib/crm/download'
import { sortCustomFieldDefs } from '@/lib/crm/customFields'
import type { CsvLookups } from '@/lib/crm/sf/toCsv'
import { IMPORT_MAX_ROWS } from '@/lib/crm/sf/importResult'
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
  const loadDefs = useCrmCustomFieldDefsLoader(spaceId)
  const [busy, setBusy] = useState(false)
  // 待っている間に一覧を離れたら、保存しない（移動先でダウンロードが始まらないように）
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const empty = rows.length === 0

  const exportCsv = async () => {
    if (empty || busy) return
    setBusy(true)
    try {
      // 定義は押したときに取る。取れる前に書き出すと、カスタム項目の列が黙って抜けるので、取れなければ書き出さない
      let all
      try {
        all = await loadDefs()
      } catch {
        if (mounted.current) toast.error('カスタム項目の定義を読めなかったため、書き出しませんでした。もう一度押してください')
        return
      }
      if (!mounted.current) return
      // 書き出しの本体は、押したときに読み込む（一覧の表示を重くしない）
      const { exportCsvFiles } = await import('@/lib/crm/sf/toCsv')
      if (!mounted.current) return
      // 取り込みは 1 回 IMPORT_MAX_ROWS 行までなので、超えるときは分けて保存する
      const defs = sortCustomFieldDefs(all.filter((d) => d.sobject === sobject))
      const files = exportCsvFiles(sobject, rows, { defs, lookups: getLookups?.() }, new Date())
      for (const file of files) downloadTextFile(file.fileName, file.text)
      if (files.length > 1) toast.success(`${IMPORT_MAX_ROWS.toLocaleString('ja-JP')} 件ずつ ${files.length} 個のファイルに分けて書き出しました`)
    } catch {
      if (mounted.current) toast.error('CSV を書き出せませんでした')
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      type="button"
      data-testid="crm-csv-export"
      disabled={empty || busy}
      title={
        empty
          ? '書き出す行がありません'
          : rows.length > IMPORT_MAX_ROWS
            ? `いま出ている ${rows.length.toLocaleString('ja-JP')} 件を、${IMPORT_MAX_ROWS.toLocaleString('ja-JP')} 件ずつ分けて CSV で書き出します`
            : `いま出ている ${rows.length.toLocaleString('ja-JP')} 件を CSV で書き出します`
      }
      onClick={() => void exportCsv()}
      className="h-7 px-2.5 text-xs font-medium rounded-md border bg-surface text-gray-600 border-gray-200 hover:bg-gray-50 transition-colors disabled:opacity-50 disabled:hover:bg-surface"
    >
      CSV で書き出す
    </button>
  )
}
