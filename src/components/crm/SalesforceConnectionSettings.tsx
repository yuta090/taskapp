'use client'

import { useEffect, useRef, useState } from 'react'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import { useSfConnection } from '@/lib/hooks/useSfConnection'
import { SalesforceSyncSettings } from './SalesforceSyncSettings'
import {
  SF_LOGIN_PRESETS,
  parseSfResult,
  resolveLoginHostInput,
  sfResultMessage,
  type SfLoginPresetId,
  type SfResultTone,
} from '@/lib/crm/sf/resultCodes'

const PRIMARY_BUTTON_CLASS =
  'h-8 rounded-md px-3 text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-500 transition-colors disabled:opacity-40 disabled:hover:bg-indigo-600'
const SMALL_BUTTON_CLASS =
  'h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors disabled:opacity-40'

const TONE_CLASS: Record<SfResultTone, string> = {
  success: 'bg-emerald-50 border-emerald-200 text-emerald-800',
  info: 'bg-gray-50 border-gray-200 text-gray-700',
  error: 'bg-red-50 border-red-200 text-red-700',
}

/** 開始・切断の失敗の文言。ルートの列挙の値なら共通の文言、二要素認証はその案内、ほかは一般の文言 */
function failureText(err: unknown, fallback: string): string {
  const code = err instanceof Error ? err.message : ''
  if (code === 'mfa_required') return '二要素認証のコードを入れ直してから、もう一度押してください。'
  const known = parseSfResult(code)
  if (known && known !== 'connected') return sfResultMessage(known).text
  return fallback
}

function formatDate(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString('ja-JP')
}

interface Props {
  spaceId: string
  /** 自分に「編集」のチェックがあるか。接続・切断のルートはこれと「付けられる人」の両方を求める */
  canWrite: boolean
  /** 認可画面へ移る。テストから差し替える */
  navigate?: (url: string) => void
}

/**
 * プロジェクト設定「営業」の Salesforce の欄。
 * 接続は space ごとに 1 つ。開始は POST で認可 URL を受け取り、画面を移す（GET のリンクにしない）。
 * callback は結果を `?sf=<列挙>` だけで返すので、それを文言にして出し、URL から外す。
 * 裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md
 */
export function SalesforceConnectionSettings(props: Props) {
  if (!props.canWrite) {
    // 「見る」だけの人は RLS で接続の行が読めないこともあり、「つないでいない」と誤って見せない
    return (
      <section data-testid="crm-sf-connection" className="mt-8">
        <h3 className="text-[13px] font-medium text-gray-900">Salesforce</h3>
        <p className="mt-0.5 text-xs text-gray-500">
          Salesforce との接続を見る・変えるには、上の表で自分の「編集」のチェックが要ります。
        </p>
      </section>
    )
  }
  return <SalesforceConnectionPanel {...props} />
}

function SalesforceConnectionPanel({ spaceId, navigate = (url) => window.location.assign(url) }: Props) {
  const { connection, isPending, isError, refetch, startConnect, disconnect } = useSfConnection({ spaceId })
  const searchParams = useSearchParams()
  const router = useRouter()
  const pathname = usePathname()

  const [preset, setPreset] = useState<SfLoginPresetId>('production')
  const [myDomain, setMyDomain] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<{ tone: SfResultTone; text: string } | null>(null)
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false)
  const [revokeManual, setRevokeManual] = useState(false)

  // callback の結果は最初の 1 回だけ読む（URL から外したあとで消えないように）
  const resultRead = useRef(false)
  useEffect(() => {
    if (resultRead.current) return
    resultRead.current = true
    const raw = searchParams.get('sf')
    if (raw === null) return
    const code = parseSfResult(raw)
    if (code) {
      setNotice(sfResultMessage(code))
      if (code === 'connected') refetch()
    }
    // 再読み込みで同じ文言を出し直さない。開いている節は残す
    router.replace(`${pathname}?section=crm`)
  }, [searchParams, router, pathname, refetch])

  const begin = async (host: string | null) => {
    if (!host || busy) return
    setBusy(true)
    setNotice(null)
    try {
      const url = await startConnect(host)
      navigate(url)
    } catch (err) {
      setNotice({ tone: 'error', text: failureText(err, '接続を始められませんでした。もう一度押してください。') })
      setBusy(false)
    }
  }

  const runDisconnect = async () => {
    if (busy) return
    setBusy(true)
    setNotice(null)
    try {
      const { revoked } = await disconnect()
      setConfirmingDisconnect(false)
      setRevokeManual(!revoked)
      setNotice({ tone: 'info', text: 'Salesforce との接続を切断しました。' })
    } catch (err) {
      setNotice({ tone: 'error', text: failureText(err, '切断できませんでした。もう一度押してください。') })
    } finally {
      setBusy(false)
    }
  }

  const host = resolveLoginHostInput(preset, myDomain)

  return (
    <section data-testid="crm-sf-connection" className="mt-8">
      <h3 className="text-[13px] font-medium text-gray-900">Salesforce</h3>
      <p className="mt-0.5 text-xs text-gray-500">
        取引先・責任者・商談を Salesforce と同期するための接続です。1 つのプロジェクトに、Salesforce の組織を 1 つつなぎます。
      </p>

      {notice && (
        <p data-testid="crm-sf-result" role="status" className={`mt-3 rounded-md border px-3 py-2 text-xs ${TONE_CLASS[notice.tone]}`}>
          {notice.text}
        </p>
      )}

      {revokeManual && (
        <p data-testid="crm-sf-revoke-manual" className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-gray-700">
          Salesforce 側のトークンを取り消せませんでした。Salesforce の設定の「接続アプリの OAuth 利用状況」から、この接続を取り消してください。
        </p>
      )}

      {isPending ? (
        <div className="mt-3 h-20 rounded-lg bg-gray-100 animate-pulse" />
      ) : isError ? (
        <div className="mt-3 flex items-center gap-2 text-xs text-gray-600">
          <span>接続の状態を読み込めませんでした。</span>
          <button type="button" onClick={refetch} className={SMALL_BUTTON_CLASS}>
            読み込み直す
          </button>
        </div>
      ) : connection ? (
        <>
          <div className="mt-3 rounded-lg border border-gray-200">
            {connection.status === 'needs_reauth' && (
              <div className="flex items-center gap-2 px-3 py-2 bg-amber-50 border-b border-amber-200 text-xs text-gray-700">
                <span className="flex-1">Salesforce への接続が切れています。同期は止まっています。つなぎ直してください。</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => begin(connection.login_host)}
                  className={PRIMARY_BUTTON_CLASS}
                >
                  つなぎ直す
                </button>
              </div>
            )}
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 px-3 py-3 text-xs">
              <dt className="text-gray-500">組織 ID</dt>
              <dd className="text-gray-900 font-mono">{connection.sf_org_id}</dd>
              <dt className="text-gray-500">接続先</dt>
              <dd className="text-gray-900 break-all">{connection.instance_url}</dd>
              <dt className="text-gray-500">ログイン先</dt>
              <dd className="text-gray-900">{connection.login_host}</dd>
              <dt className="text-gray-500">つないだ日</dt>
              <dd className="text-gray-900">{formatDate(connection.connected_at)}</dd>
            </dl>
            <div className="flex justify-end px-3 pb-3">
              {!confirmingDisconnect && (
                <button type="button" disabled={busy} onClick={() => setConfirmingDisconnect(true)} className={SMALL_BUTTON_CLASS}>
                  切断
                </button>
              )}
            </div>
            {confirmingDisconnect && (
              <div className="flex items-center gap-2 px-3 py-2 bg-amber-50 border-t border-amber-200 text-xs text-gray-700">
                <span className="flex-1">切断すると、Salesforce との同期が止まります。つなぎ直すまで再開しません。</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={runDisconnect}
                  className="h-7 rounded-md px-2.5 text-xs font-medium bg-red-600 text-white hover:bg-red-500 transition-colors disabled:opacity-40"
                >
                  切断する
                </button>
                <button type="button" disabled={busy} onClick={() => setConfirmingDisconnect(false)} className={SMALL_BUTTON_CLASS}>
                  やめる
                </button>
              </div>
            )}
          </div>
          {connection.status === 'active' && <SalesforceSyncSettings spaceId={spaceId} sfOrgId={connection.sf_org_id} />}
        </>
      ) : (
        <div className="mt-3 rounded-lg border border-gray-200 px-3 py-3">
          <fieldset>
            <legend className="text-xs text-gray-700">ログイン先</legend>
            <div className="mt-1.5 flex flex-col gap-1.5">
              {SF_LOGIN_PRESETS.map((p) => (
                <label key={p.id} className="inline-flex items-center gap-2 text-xs text-gray-700">
                  <input
                    type="radio"
                    name={`crm-sf-login-${spaceId}`}
                    value={p.id}
                    checked={preset === p.id}
                    onChange={() => setPreset(p.id)}
                    className="h-3.5 w-3.5 accent-indigo-600"
                  />
                  {p.label}
                </label>
              ))}
            </div>
          </fieldset>
          {preset === 'my_domain' && (
            <input
              type="text"
              aria-label="私のドメインのホスト名"
              placeholder="example.my.salesforce.com"
              value={myDomain}
              onChange={(e) => setMyDomain(e.target.value)}
              className="mt-2 h-8 w-full max-w-sm rounded-md border border-gray-200 bg-surface px-2 text-xs text-gray-900"
            />
          )}
          <div className="mt-3">
            <button type="button" disabled={!host || busy} onClick={() => begin(host)} className={PRIMARY_BUTTON_CLASS}>
              Salesforce につなぐ
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
