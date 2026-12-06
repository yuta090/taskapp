'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { replaceQuery } from '@/components/crm/replaceQuery'
import { useCrmAccessMine, selectMyAccess } from '@/lib/hooks/useCrmAccess'
import { useCrmImport } from '@/lib/hooks/useCrmImport'
import { useCrmCustomFieldDefs } from '@/lib/hooks/useCrmCustomFieldDefs'
import { decodeCsvBytes, parseCsv } from '@/lib/crm/csv'
import {
  SF_OBJECT_NAMES,
  SF_SCHEMAS,
  isSfObjectName,
  type SfObjectName,
} from '@/lib/crm/sf/schema'
import {
  autoMapHeaders,
  convertRowChecked,
  CUSTOM_TARGET,
  fieldTarget,
  SFID_TARGET,
  SKIP_TARGET,
  skipUuidColumns,
  type ImportRow,
  type MappingTarget,
} from '@/lib/crm/sf/fromSf'
import { IMPORT_MAX_ROWS, describeImportError, type ImportResult } from '@/lib/crm/sf/importResult'

interface ImportClientProps {
  orgId: string
  spaceId: string
}

/** 照合の方法。id = Id 列（なければ新規）／key = 種類ごとの項目で照合／none = 照合しない（すべて新規） */
type MatchMode = 'id' | 'key' | 'none'

interface LoadedFile {
  name: string
  encoding: 'utf-8' | 'shift_jis'
  headers: string[]
  /** 見出しを除いた行（空の行も含む。行番号を元のファイルのままにするため） */
  rows: string[][]
  /** 大きすぎて途中で読むのをやめた（このときは取り込ませない） */
  truncated: boolean
}

/**
 * 読む行数の上限（見出しを除く）。取り込める行数の 2 倍まで読み、空の行が混じっていても数え違えないようにする。
 * これに達したファイルは途中までしか読まないので、取り込みには進ませない（大きいファイルで画面を止めない）
 */
const READ_MAX_ROWS = IMPORT_MAX_ROWS * 2

/** 取り込んだあとに戻る一覧のタブ */
const TAB_BY_OBJECT: Record<SfObjectName, string> = {
  Account: 'accounts',
  Contact: 'contacts',
  Opportunity: 'opportunities',
  Lead: 'leads',
  Task: 'todos',
}

const ENCODING_LABEL = { 'utf-8': 'UTF-8', shift_jis: 'Shift_JIS' } as const

/** 200 件は DB が返す失敗の上限。これに達したら、実際はもっと多い */
const ERROR_LIST_LIMIT = 200

const SECTION_TITLE = 'text-xs font-semibold text-gray-700'
const SELECT_CLASS = 'h-7 px-2 text-xs text-gray-700 bg-surface border border-gray-200 rounded-md max-w-full'
const PRIMARY_BUTTON =
  'h-8 rounded-md px-3 text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-50 disabled:hover:bg-indigo-600 transition-colors'
const SECONDARY_BUTTON =
  'h-8 rounded-md px-3 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 disabled:opacity-50 transition-colors'

/** RPC に送る行。予行の結果はこれに結び付けて持ち、確定は同じものだけを送る */
interface PreparedImport {
  rows: ImportRow[]
  rowNumbers: number[]
  cellErrors: Array<{ row: number; header: string; message: string; kind?: 'reference' }>
}

/** 確定が取り込めなかった記録。入力を変えても消さず、送ったファイル名を添えて出す */
type CommitFailure =
  | { fileName: string; kind: 'rows'; res: ImportResult; rowNumbers: number[] }
  | { fileName: string; kind: 'network'; message: string }

function readFileBytes(file: File): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer))
    reader.onerror = () => reject(reader.error ?? new Error('ファイルを読めませんでした'))
    reader.readAsArrayBuffer(file)
  })
}

function targetValue(target: MappingTarget): string {
  return target.kind === 'field' ? `field:${target.sf}` : target.kind
}

function targetFromValue(value: string): MappingTarget {
  if (value === 'custom') return CUSTOM_TARGET
  if (value === 'sfid') return SFID_TARGET
  if (value.startsWith('field:')) return fieldTarget(value.slice('field:'.length))
  return SKIP_TARGET
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback
}

export function ImportClient({ orgId, spaceId }: ImportClientProps) {
  const searchParams = useSearchParams()
  const { rows: mineRows, isPending, isLoadingError } = useCrmAccessMine(orgId)
  const { canWrite } = selectMyAccess(mineRows, spaceId)
  const { run } = useCrmImport(spaceId)
  // カスタム項目の定義。定義のある列は、定義の型にして送る（読み込めるまで送らない）
  const { defsOf, isPending: defsPending, isLoadingError: defsError } = useCrmCustomFieldDefs({ spaceId })

  const initialObject = searchParams.get('object')
  const [sobject, setSobject] = useState<SfObjectName>(isSfObjectName(initialObject) ? initialObject : 'Account')
  const [file, setFile] = useState<LoadedFile | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [targets, setTargets] = useState<MappingTarget[]>([])
  // 別のプロジェクトから移す: Id と uuid の参照列を取り込まない（uuid は元の space の行を指すため）
  const [moveMode, setMoveMode] = useState(false)
  const [matchOverride, setMatchOverride] = useState<MatchMode | null>(null)
  // 予行の結果。送った行（source）と一緒に持ち、いまの入力と同じときだけ確定できる
  const [preview, setPreview] = useState<{ res: ImportResult; source: PreparedImport } | null>(null)
  const result = preview?.res ?? null
  const [commitFailure, setCommitFailure] = useState<CommitFailure | null>(null)
  // ファイルを読んでいる間は、前のファイルの行で予行・確定を送らせない
  const [loading, setLoading] = useState(false)
  const [done, setDone] = useState<ImportResult | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [running, setRunning] = useState(false)
  const readSeq = useRef(0)

  const schema = SF_SCHEMAS[sobject]

  const clearOutcome = useCallback(() => {
    setPreview(null)
    setFailure(null)
  }, [])

  const mapHeaders = useCallback(
    (target: SfObjectName, headers: readonly string[], move: boolean) => {
      const auto = autoMapHeaders(target, headers)
      return move ? skipUuidColumns(headers, auto) : auto
    },
    []
  )

  const changeObject = useCallback(
    (next: SfObjectName) => {
      setSobject(next)
      replaceQuery('object', next)
      setMatchOverride(null)
      clearOutcome()
      setFile((current) => {
        if (current) setTargets(mapHeaders(next, current.headers, moveMode))
        return current
      })
    },
    [clearOutcome, mapHeaders, moveMode]
  )

  const changeMoveMode = useCallback(
    (next: boolean) => {
      setMoveMode(next)
      clearOutcome()
      // オンは、いまの対応から外す（選び直した列は残す）。オフは自動の対応に戻す
      setTargets((current) => (next && file ? skipUuidColumns(file.headers, current) : file ? mapHeaders(sobject, file.headers, false) : current))
    },
    [clearOutcome, file, mapHeaders, sobject]
  )

  // 読み込みが終わった時点の対象と移すモードで列を割り当てる（読み込み中に変わっても、古い設定で作らない）
  const latestSettings = useRef({ sobject, moveMode })
  useEffect(() => {
    latestSettings.current = { sobject, moveMode }
  }, [sobject, moveMode])

  const loadFile = useCallback(
    async (picked: File) => {
      const seq = (readSeq.current += 1)
      clearOutcome()
      setMatchOverride(null)
      setLoading(true)
      try {
        const { text, encoding } = decodeCsvBytes(await readFileBytes(picked))
        if (seq !== readSeq.current) return
        const [headers, ...rows] = parseCsv(text, { maxRows: READ_MAX_ROWS + 2 })
        const truncated = rows.length > READ_MAX_ROWS
        if (truncated) rows.length = READ_MAX_ROWS
        if (!headers) {
          setFile(null)
          setFileError('ファイルが空です')
          return
        }
        setFileError(null)
        setFile({ name: picked.name, encoding, headers, rows, truncated })
        setTargets(mapHeaders(latestSettings.current.sobject, headers, latestSettings.current.moveMode))
      } catch (err) {
        if (seq !== readSeq.current) return
        setFile(null)
        setFileError(errorText(err, 'ファイルを読めませんでした'))
      } finally {
        if (seq === readSeq.current) setLoading(false)
      }
    },
    [clearOutcome, mapHeaders]
  )

  const changeTarget = useCallback(
    (index: number, value: string) => {
      setTargets((current) => current.map((t, i) => (i === index ? targetFromValue(value) : t)))
      clearOutcome()
    },
    [clearOutcome]
  )

  // 照合の方法: Id 列が割り当てられていれば Id。無ければ種類ごとの既定。その項目も無ければ照合しない
  const isMapped = useCallback(
    (sf: string) => targets.some((t) => t.kind === 'field' && t.sf === sf),
    [targets]
  )
  // 外部 ID（sf_id）の列も、Id で照合に使える
  const idAvailable = isMapped('Id') || targets.some((t) => t.kind === 'sfid')
  const keyAvailable = schema.match.requires.every(isMapped)
  const defaultMode: MatchMode = idAvailable ? 'id' : keyAvailable ? 'key' : 'none'
  const mode: MatchMode =
    matchOverride === 'none' || (matchOverride === 'id' && idAvailable) || (matchOverride === 'key' && keyAvailable)
      ? matchOverride
      : defaultMode

  // RPC に送る行。空の行・取り込む値が 1 つも無い行は送らず、元の行番号を控える（失敗の行番号を元のファイルに合わせる）
  const prepared = useMemo((): PreparedImport => {
    const rows: ImportRow[] = []
    const rowNumbers: number[] = []
    // 定義の型に変えられないセル（送る前に画面に出す。1 つでもあれば送らせない）
    const cellErrors: PreparedImport['cellErrors'] = []
    if (!file) return { rows, rowNumbers, cellErrors }
    const defs = defsOf(sobject)
    file.rows.forEach((cells, index) => {
      const { row, errors } = convertRowChecked(sobject, file.headers, cells, targets, defs, { move: moveMode })
      for (const e of errors) cellErrors.push({ row: index + 1, ...e })
      // 「Id で照合」以外では Id を送らない（sf_id があると、DB は名前・メールでの照合に進まない）
      if (mode !== 'id') {
        delete row.id
        delete row.sf_id
      }
      if (Object.keys(row).length === 0) return
      rows.push(row)
      rowNumbers.push(index + 1)
    })
    return { rows, rowNumbers, cellErrors }
  }, [file, sobject, targets, mode, defsOf, moveMode])

  const tooMany = !!file?.truncated || prepared.rows.length > IMPORT_MAX_ROWS
  const canRun =
    !!file && prepared.rows.length > 0 && !tooMany && !running && !loading && !defsPending && !defsError && prepared.cellErrors.length === 0

  // いまの入力（ファイル・列の対応・対象・照合・移すモード）で作った行。送ったときと変わっていたら、その応答は捨てる
  const latestPrepared = useRef(prepared)
  useEffect(() => {
    latestPrepared.current = prepared
  }, [prepared])

  const runImport = useCallback(
    async (commit: boolean) => {
      if (running || loading) return
      // 行のエラーが 1 件でもあるうちは送らない（ボタンの無効化をすり抜けても止める）
      if (prepared.cellErrors.length > 0) return
      // 確定は、予行で確かめた入力と同じときだけ送る
      if (commit && preview?.source !== prepared) {
        setFailure('予行のあとで、ファイルや設定が変わりました。もう一度、予行から始めてください')
        return
      }
      const sent = prepared
      const fileName = file?.name ?? ''
      // ファイルを選び直した直後（読み込みの途中）も、送ったときと変わった扱いにする
      const sentSeq = readSeq.current
      const isCurrent = () => latestPrepared.current === sent && readSeq.current === sentSeq
      setRunning(true)
      setFailure(null)
      setCommitFailure(null)
      try {
        const res = await run({
          sobject,
          rows: sent.rows,
          match: mode === 'key' ? schema.match.value : null,
          commit,
        })
        if (commit && res.committed) {
          // 実際に取り込まれたものは、入力が変わっていても完了として知らせる
          setPreview(null)
          setDone(res)
        } else if (commit) {
          // 取り込めなかった確定は、入力が変わっていても捨てない（全件が巻き戻っている）
          setPreview(null)
          setCommitFailure({ fileName, kind: 'rows', res, rowNumbers: sent.rowNumbers })
        } else if (isCurrent()) {
          setPreview({ res, source: sent })
        }
      } catch (err) {
        const message = errorText(err, '取り込みに失敗しました')
        if (commit) {
          // 保存されたか分からないので、予行の結果を捨てる（同じ「取り込む」をもう一度押させない。再開は予行から）
          setPreview(null)
          setCommitFailure({ fileName, kind: 'network', message })
        }
        else if (isCurrent()) setFailure(message)
      } finally {
        setRunning(false)
      }
    },
    [running, loading, run, sobject, prepared, preview, file, mode, schema.match.value]
  )

  const reset = useCallback(() => {
    readSeq.current += 1
    setFile(null)
    setFileError(null)
    setTargets([])
    setMatchOverride(null)
    setPreview(null)
    setDone(null)
    setFailure(null)
    setCommitFailure(null)
    setLoading(false)
  }, [])

  // チェックの確認が済んで、編集のチェックが無いときだけ止める（確認中は断定しない。本体の判定は DB）
  if (!isPending && !isLoadingError && !canWrite) {
    return (
      <div className="flex-1 flex items-center justify-center px-6">
        <p className="text-sm text-gray-500">編集の権限がありません</p>
      </div>
    )
  }

  const toggleClass = (active: boolean) =>
    `h-7 px-2.5 text-xs font-medium rounded-md border transition-colors disabled:opacity-50 ${
      active ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-surface text-gray-600 border-gray-200 hover:bg-gray-50'
    }`

  const listHref = `/${orgId}/project/${spaceId}/crm/${TAB_BY_OBJECT[sobject]}`
  const firstValues = file?.rows.find((cells) => cells.some((c) => c.trim() !== '')) ?? []

  if (done) {
    return (
      <div className="flex-1 min-h-0 overflow-y-auto bg-surface">
        <div className="max-w-4xl mx-auto px-4 py-6 space-y-3">
          <div data-testid="crm-import-done" role="status" className="rounded-md border border-gray-200 bg-gray-50 px-4 py-3 space-y-1">
            <p className="text-sm font-medium text-gray-900">取り込みました</p>
            <p className="text-xs text-gray-600 tabular-nums">
              新規 {done.inserted} 件・上書き {done.updated} 件
            </p>
          </div>
          <div className="flex items-center gap-3">
            <Link href={listHref} className="text-xs text-indigo-ink hover:underline underline-offset-2">
              {`${schema.label}の一覧へ戻る`}
            </Link>
            <button type="button" onClick={reset} className={SECONDARY_BUTTON}>
              続けて別のファイルを取り込む
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex-1 min-h-0 overflow-y-auto bg-surface">
      <div className="max-w-4xl mx-auto px-4 py-4 space-y-5">
        <div className="space-y-1">
          <h2 className="text-sm font-semibold text-gray-900">CSV の取り込み</h2>
          <p className="text-xs text-gray-500">
            Salesforce から書き出した CSV などを取り込みます。1 回に取り込めるのは {IMPORT_MAX_ROWS.toLocaleString('ja-JP')} 行までです。
            1 行でも取り込めない行があると、何も取り込みません。
          </p>
        </div>

        <section aria-label="取り込む対象" className="space-y-2">
          <h3 className={SECTION_TITLE}>1. 取り込む対象</h3>
          <div className="flex flex-wrap items-center gap-2">
            {SF_OBJECT_NAMES.map((name) => (
              <button
                key={name}
                type="button"
                aria-pressed={sobject === name}
                disabled={running || loading}
                onClick={() => changeObject(name)}
                className={toggleClass(sobject === name)}
              >
                {SF_SCHEMAS[name].label}
              </button>
            ))}
          </div>
        </section>

        <section aria-label="ファイル" className="space-y-2">
          <h3 className={SECTION_TITLE}>2. ファイル</h3>
          <input
            type="file"
            accept=".csv,text/csv"
            aria-label="CSV ファイルを選ぶ"
            disabled={running}
            onChange={(e) => {
              const picked = e.target.files?.[0]
              e.target.value = ''
              if (picked) void loadFile(picked)
            }}
            className="block text-xs text-gray-600 file:mr-3 file:h-7 file:rounded-md file:border file:border-gray-200 file:bg-surface file:px-2.5 file:text-xs file:font-medium file:text-gray-700 hover:file:bg-gray-50"
          />
          {fileError && (
            <p role="alert" className="text-xs text-red-600">
              {fileError}
            </p>
          )}
          {file && (
            <p className="text-xs text-gray-500 tabular-nums">
              {file.name}（{file.rows.length.toLocaleString('ja-JP')} 行・{ENCODING_LABEL[file.encoding]} として読みました）
            </p>
          )}
          {file && file.rows.length === 0 && <p className="text-xs text-red-600">データの行がありません</p>}
        </section>

        {file && file.rows.length > 0 && (
          <>
            <section aria-label="列の対応" className="space-y-2">
              <h3 className={SECTION_TITLE}>3. 列の対応</h3>
              <p className="text-xs text-gray-500">見出しから自動で選びました。違う列は選び直してください。</p>
              <label className="flex items-center gap-1.5 text-xs text-gray-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={moveMode}
                  disabled={loading}
                  onChange={(e) => changeMoveMode(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-gray-300 accent-indigo-600"
                />
                別のプロジェクトから移す
              </label>
              {moveMode && (
                <p className="text-xs text-gray-500">
                  Id と、取引先・責任者などを指す uuid の列は取り込みません。名前・メールの列（Parent.Name・Who.Email など）で結びます。移す先に同じ TaskAppSfId の行があれば、その行を更新し、無ければ新しく作ります。TaskAppSfId が空の行（TaskApp で作った行）は、取り込むたびに新しく作られます。移す取り込みは 1 回だけにし、やり直すときは移行先の行を消してからにしてください。
                </p>
              )}
              <div data-testid="crm-import-mapping" className="overflow-x-auto border border-gray-100 rounded-md">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-gray-50 text-[11px] font-medium text-gray-500 text-left">
                      <th className="px-3 py-1.5 font-medium">見出し</th>
                      <th className="px-3 py-1.5 font-medium">先頭行の値</th>
                      <th className="px-3 py-1.5 font-medium">取り込み先</th>
                    </tr>
                  </thead>
                  <tbody>
                    {file.headers.map((header, index) => (
                      <tr key={index} className="border-t border-gray-100">
                        <td className="px-3 py-1.5 text-gray-900 font-medium whitespace-nowrap">{header === '' ? '（見出しなし）' : header}</td>
                        <td className="px-3 py-1.5 text-gray-500">
                          <span className="block max-w-[16rem] truncate">{firstValues[index] ?? ''}</span>
                        </td>
                        <td className="px-3 py-1.5">
                          <select
                            aria-label={`「${header}」の取り込み先`}
                            value={targetValue(targets[index] ?? SKIP_TARGET)}
                            onChange={(e) => changeTarget(index, e.target.value)}
                            className={SELECT_CLASS}
                          >
                            <option value="skip">取り込まない</option>
                            <option value="custom">カスタム項目として保存</option>
                            <option value="sfid">外部 ID（sf_id）</option>
                            <optgroup label={`${schema.label}の項目`}>
                              {schema.fields.map((f) => (
                                <option key={f.sf} value={`field:${f.sf}`}>
                                  {`${f.label}（${f.sf}）`}
                                </option>
                              ))}
                            </optgroup>
                          </select>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section aria-label="照合の設定" className="space-y-2">
              <h3 className={SECTION_TITLE}>4. 照合の方法</h3>
              <p className="text-xs text-gray-500">
                すでにある行と同じものを見つけたら、新しく作らずに上書きします。Id 列で照合するとき以外は、Id 列を使いません。
              </p>
              <select
                aria-label="照合の方法"
                value={mode}
                onChange={(e) => {
                  setMatchOverride(e.target.value as MatchMode)
                  clearOutcome()
                }}
                className={SELECT_CLASS}
              >
                <option value="id" disabled={!idAvailable}>
                  Id 列で照合（Id が無い行は新規）
                </option>
                <option value="key" disabled={!keyAvailable}>
                  {`${schema.match.label}で照合`}
                </option>
                <option value="none">照合しない（すべて新規）</option>
              </select>
            </section>

            <section aria-label="予行" className="space-y-3">
              <h3 className={SECTION_TITLE}>5. 予行</h3>
              <p className="text-xs text-gray-500">予行では、何も取り込まずに、新規・上書きの件数と取り込めない行だけを調べます。</p>
              {tooMany && (
                <p data-testid="crm-import-too-many" role="alert" className="text-xs text-red-600">
                  {`${file?.truncated ? `${READ_MAX_ROWS.toLocaleString('ja-JP')} 行を超えています` : `${prepared.rows.length.toLocaleString('ja-JP')} 行あります`}。1 回に取り込めるのは ${IMPORT_MAX_ROWS.toLocaleString('ja-JP')} 行までです。ファイルを分けて、1 つずつ取り込んでください。`}
                </p>
              )}
              {defsError && (
                <p role="alert" className="text-xs text-red-600">
                  カスタム項目の定義を読めませんでした。画面を読み込み直してください。
                </p>
              )}
              {prepared.cellErrors.length > 0 && (
                <div className="space-y-1">
                  {prepared.cellErrors.some((e) => e.kind !== 'reference') && (
                    <p className="text-xs text-gray-600">
                      取り込めないセルがあります（カスタム項目の型・移す先に定義の無い列など）。ファイルを直して選び直すか、その列を「取り込まない」にしてください。
                    </p>
                  )}
                  {prepared.cellErrors.some((e) => e.kind === 'reference') && (
                    <p className="text-xs text-gray-600">
                      参照先が外れる行があります。この列は「取り込まない」にしても直りません。元のプロジェクトで、参照先の名前・メールを入れて（一覧を開いて読み込んでから）書き出し直してください。
                    </p>
                  )}
                  <ul data-testid="crm-import-row-errors" className="max-h-64 overflow-y-auto divide-y divide-gray-100 border border-gray-100 rounded-md">
                    {prepared.cellErrors.slice(0, ERROR_LIST_LIMIT).map((e, i) => (
                      <li key={i} className="flex items-baseline gap-3 px-3 py-1.5 text-xs">
                        <span className="w-16 flex-shrink-0 text-gray-500 tabular-nums">{`${e.row} 行目`}</span>
                        <span className="text-gray-900">{`「${e.header}」: ${e.message}`}</span>
                      </li>
                    ))}
                  </ul>
                  {prepared.cellErrors.length > ERROR_LIST_LIMIT && (
                    <p className="text-xs text-gray-500">先頭の {ERROR_LIST_LIMIT} 件だけを出しています。</p>
                  )}
                </div>
              )}
              {!tooMany && prepared.rows.length === 0 && (
                <p className="text-xs text-gray-500">取り込む値がありません。取り込み先を選ぶと、予行を出せます。</p>
              )}
              <div className="flex items-center gap-3">
                <button type="button" disabled={!canRun} onClick={() => void runImport(false)} className={SECONDARY_BUTTON}>
                  予行
                </button>
                {running && <span className="text-xs text-gray-500">確認しています</span>}
              </div>
              {failure && (
                <p role="alert" className="text-xs text-red-600">
                  {failure}
                </p>
              )}
              {commitFailure && (
                <div data-testid="crm-import-commit-failure" role="alert" className="rounded-md border border-red-200 px-4 py-3 space-y-2">
                  {commitFailure.kind === 'rows' ? (
                    <>
                      <p className="text-xs font-semibold text-red-600">{`「${commitFailure.fileName}」は取り込めませんでした`}</p>
                      <p className="text-xs text-gray-600">
                        1 行でも取り込めないと、何も取り込まれません。この取り込みは全件が巻き戻っていて、何も保存されていません。ファイルを直して、もう一度選んでください。
                        行番号は、見出しの次の行を 1 行目として数えています。
                      </p>
                      {commitFailure.res.errors.length > 0 && (
                        <>
                          <span data-testid="crm-import-failed" className="text-xs font-semibold text-red-600">
                            {`取り込めない ${commitFailure.res.errors.length}${commitFailure.res.errors.length >= ERROR_LIST_LIMIT ? ' 件以上' : ' 件'}`}
                          </span>
                          <ul data-testid="crm-import-errors" className="max-h-64 overflow-y-auto divide-y divide-gray-100 border border-gray-100 rounded-md">
                            {commitFailure.res.errors.map((e, i) => (
                              <li key={i} className="flex items-baseline gap-3 px-3 py-1.5 text-xs">
                                <span className="w-16 flex-shrink-0 text-gray-500 tabular-nums">{`${commitFailure.rowNumbers[e.row - 1] ?? e.row} 行目`}</span>
                                <span className="text-gray-900">{describeImportError(e.code, e.message)}</span>
                              </li>
                            ))}
                          </ul>
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <p className="text-xs font-semibold text-red-600">{`「${commitFailure.fileName}」の取り込みが、通信エラーで終わりました`}</p>
                      <p className="text-xs text-gray-600">
                        保存されたかどうか分かりません。一覧を開いて、取り込めているかを確かめてから、必要ならもう一度取り込んでください。
                      </p>
                      <p className="text-xs text-gray-500">{commitFailure.message}</p>
                    </>
                  )}
                </div>
              )}

              {result && (
                <div data-testid="crm-import-result" className="rounded-md border border-gray-200 px-4 py-3 space-y-3">
                  <div className="flex flex-wrap items-center gap-4 text-xs tabular-nums">
                    <span data-testid="crm-import-inserted" className="text-gray-900">
                      {`新規 ${result.inserted} 件`}
                    </span>
                    <span
                      data-testid="crm-import-updated"
                      className={result.updated > 0 ? 'font-semibold text-gray-900 bg-gray-100 rounded px-1.5 py-0.5' : 'text-gray-600'}
                    >
                      {`上書き ${result.updated} 件`}
                    </span>
                    {result.errors.length > 0 && (
                      <span data-testid="crm-import-failed" className="font-semibold text-red-600">
                        {`取り込めない ${result.errors.length}${result.errors.length >= ERROR_LIST_LIMIT ? ' 件以上' : ' 件'}`}
                      </span>
                    )}
                  </div>

                  {result.errors.length > 0 ? (
                    <>
                      <p className="text-xs text-gray-600">
                        1 行でも取り込めないと、何も取り込まれません。ファイルを直して、もう一度選んでください。
                        行番号は、見出しの次の行を 1 行目として数えています。
                      </p>
                      <ul data-testid="crm-import-errors" className="max-h-64 overflow-y-auto divide-y divide-gray-100 border border-gray-100 rounded-md">
                        {result.errors.map((e, i) => (
                          <li key={i} className="flex items-baseline gap-3 px-3 py-1.5 text-xs">
                            <span className="w-16 flex-shrink-0 text-gray-500 tabular-nums">{`${prepared.rowNumbers[e.row - 1] ?? e.row} 行目`}</span>
                            <span className="text-gray-900">{describeImportError(e.code, e.message)}</span>
                          </li>
                        ))}
                      </ul>
                      {result.errors.length >= ERROR_LIST_LIMIT && (
                        <p className="text-xs text-gray-500">先頭の {ERROR_LIST_LIMIT} 件だけを出しています。</p>
                      )}
                    </>
                  ) : (
                    <div className="space-y-2">
                      {result.updated > 0 && (
                        <p className="text-xs text-gray-600">
                          すでにある {result.updated} 件を書き換えます。もとに戻せないので、内容を確かめてから取り込んでください。
                        </p>
                      )}
                      <button
                        type="button"
                        disabled={running || loading || preview?.source !== prepared}
                        onClick={() => void runImport(true)}
                        className={PRIMARY_BUTTON}
                      >
                        取り込む
                      </button>
                      {preview?.source !== prepared && (
                        <p className="text-xs text-gray-600">予行のあとで、ファイルや設定が変わりました。もう一度、予行から始めてください。</p>
                      )}
                    </div>
                  )}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
