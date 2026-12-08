'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Plus, X as XIcon } from '@phosphor-icons/react'
import { INPUT_CLASS } from '@/components/crm/InspectorField'
import { linkFailureMessage } from '@/lib/crm/accountProjects'

/** 節に並べる、結んだプロジェクト 1 件 */
export interface AccountProjectItem {
  /** 結びつきの id（外すときに渡す） */
  id: string
  name: string
  /** プロジェクトを開く URL。見られないプロジェクト（自分の space の一覧に無い）は null でリンクにしない */
  href: string | null
  /** 楽観的に足した行で、DB に入るのをまだ待っている。この間は外せない（入る前に消すと、あとから入って消えたはずの行が戻る） */
  pending?: boolean
}

/** Inspector の `projectsSection` に渡す、プロジェクトの節の中身（渡さなければ節を出さない） */
export interface AccountProjectsSectionData {
  /** 結んだプロジェクト（呼び出し側が、開いた取引先の分だけ読み、名前を引いて渡す。ここからは取りに行かない） */
  items: readonly AccountProjectItem[]
  /** 読み込み中（まだ 1 回も届いていない）。この間は件数を出さず「読み込み中」と出す（0 件に見せない） */
  isPending?: boolean
  /** 一度も取れないまま取得に失敗した。「結んだプロジェクトはまだありません」と出さず、取得失敗の文言と、onReload があれば「もう一度読み込む」を出す（items に手元の行があれば、その一覧も併記する） */
  isLoadingError?: boolean
  /** 一覧の取得をやり直す（取得に失敗したときの「もう一度読み込む」） */
  onReload?: () => void
  /** 結べるプロジェクト（呼び出し側が絞って渡す。onLink があるときの選択肢） */
  candidates?: ReadonlyArray<{ id: string; name: string }>
  /** プロジェクトを結ぶ。渡さなければ「＋」を出さない（商談の Inspector は一覧だけ） */
  onLink?: (projectSpaceId: string) => Promise<void> | void
  /** 結びつきを外す（プロジェクトは消えない）。渡さなければ外すボタンを出さない */
  onUnlink?: (id: string) => Promise<void> | void
  /**
   * 「プロジェクトを作る」（商談の Inspector）。渡さなければ出さない。
   * onCreate は作って結ぶまでを行い、失敗したときだけ画面に出す文を返す（成功は null）。
   * 作れたが結べなかったときは、文と作ったプロジェクト（created）を返す。画面は「結び直す」に変わり、
   * 押すと resume に created を渡して呼ぶ（作らず、そのプロジェクトへ結ぶだけにする）
   */
  create?: {
    /**
     * 結ぶ先の取引先（商談の取引先。空なら送信できない）。フォームと「結び直す」の状態は、この取引先のものとして持ち、
     * 取引先が変わったら捨てる（作ったプロジェクトを、別の取引先へ結んでしまわないため）
     */
    accountId: string | null
    /** 名前の初期値（商談の名前） */
    initialName: string
    /** 空でなければ押せない。その理由を出す（取引先が空のとき） */
    disabledReason: string | null
    /** 候補の確認が失敗して止まっているときに渡す。「もう一度確認する」を出し、押すと確認をやり直す */
    onRecheck?: () => void
    /**
     * 作れたが結べていないプロジェクト（画面を開き直しても残っている分。無ければ null）。
     * ある間は「プロジェクトを作る」を出さず、このプロジェクトへ結び直す操作だけにする
     */
    relink?: { id: string; name: string } | null
    /**
     * 結び直しの記録（共有ストア）の今の値を同期で読む。作成の返事を処理するとき、props（描画のあとに届く）でなく今の記録で判断するために使う。
     * 渡さなければ relink（props）の最新値で判断する
     */
    getRelink?: () => { id: string; name: string } | null
    /** 結び直しの応答を待っている間 true。この間は取りやめられない（応答が失敗したとき、取りやめた記録を戻してしまうため） */
    relinkPending?: boolean
    onCreate: (
      name: string,
      resume?: { id: string; name: string }
    ) => Promise<string | null | { message: string; created: { id: string; name: string } }>
    /**
     * 「結び直す」を取りやめる（作ったプロジェクトは消さず、結ばずに閉じて「プロジェクトを作る」へ戻す）。
     * 渡さなければ取りやめるボタンを出さない。フォームを閉じるだけの「やめる」とは別の操作
     */
    onDiscard?: () => void
  }
}

interface AccountProjectsSectionProps extends AccountProjectsSectionData {
  /** 編集できる人（営業の space のチェックの「編集」あり）。結ぶ・外す・作るを出す */
  canEdit: boolean
}

const NO_CANDIDATES: ReadonlyArray<{ id: string; name: string }> = []

/**
 * 取引先・商談の Inspector に出す「プロジェクト」の節。取引先に結んだ、同じ組織のプロジェクト（別の space）を並べる。
 * 結ぶ・外すはその場で反映する（保存ボタンは無い）。「プロジェクトを作る」は名前を確かめてから、作って結ぶ。
 */
export function AccountProjectsSection({
  items,
  isPending = false,
  isLoadingError = false,
  onReload,
  candidates = NO_CANDIDATES,
  onLink,
  onUnlink,
  create,
  canEdit,
}: AccountProjectsSectionProps) {
  const [linking, setLinking] = useState(false)
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 作れたが結べなかったプロジェクト。操作を始めたときの取引先の id と組で持つ。あるあいだは名前を変えられず、「結び直す」で結ぶだけにする
  const [resume, setResume] = useState<{ id: string; name: string; accountId: string } | null>(null)
  // フォームを開いたときの取引先（これと今の取引先が違えば、フォームも再試行の状態も捨てる）
  const [formAccountId, setFormAccountId] = useState<string | null>(null)
  // フォームが「結び直し」の形になったことがあるか（共有ストアの記録が消えたら、この形のフォームは閉じる）
  const [formResuming, setFormResuming] = useState(false)
  // state の更新は次の描画まで反映されないので、連打で 2 回目が通らないよう ref でも止める
  const busyRef = useRef(false)

  const canLink = canEdit && !!onLink
  const canUnlink = canEdit && !!onUnlink
  const canCreate = canEdit && !!create

  const accountId = create?.accountId ?? null
  // 通信から返ってきたとき、操作を始めたあとに取引先が変わっていないか確かめる用
  const accountIdRef = useRef(accountId)
  useEffect(() => {
    accountIdRef.current = accountId
  }, [accountId])
  // 結び直しの記録（共有ストア）の最新値。作成の返事を待つ間に記録が消えた（外から確定した）かを確かめる用
  const relinkRef = useRef(create?.relink)
  useEffect(() => {
    relinkRef.current = create?.relink
  }, [create?.relink])

  // 取引先が変わった（空になった）ら、開いているフォームを初期化する（描画の途中で、自分の state だけを直す）
  if (creating && formAccountId !== accountId) {
    setCreating(false)
    setError(null)
    setResume(null)
    setName('')
    setFormAccountId(null)
    setFormResuming(false)
  }
  // 今の取引先のぶんの再試行だけを有効にする
  // 画面を開き直しても残っている結び直し（ストアから渡される）も、同じ扱いにする
  const storedResume = create?.relink && accountId != null ? { ...create.relink, accountId } : null
  // 呼び出し側が relink（共有ストアの記録。無ければ null）を渡すときは、結び直しの正本はそれだけにする。
  // フォームのローカルの resume を優先すると、別の画面で確定して記録が消えたあとも「結び直す」が残る
  const relinkManaged = create?.relink !== undefined
  const activeResume = relinkManaged ? storedResume : resume && resume.accountId === accountId ? resume : storedResume
  // 結び直しの形で開いていたフォームは、記録が消えたら（外から確定したら）エラーごと閉じる
  if (creating && activeResume && !formResuming) setFormResuming(true)
  if (creating && formResuming && !activeResume) {
    setCreating(false)
    setError(null)
    setResume(null)
    setName('')
    setFormResuming(false)
  }

  const openCreate = () => {
    if (accountId == null) return
    setName(create?.initialName ?? '')
    setError(null)
    setResume(null)
    setFormAccountId(accountId)
    setFormResuming(false)
    setCreating(true)
  }
  const closeCreate = () => {
    setCreating(false)
    setError(null)
    setResume(null)
    setFormResuming(false)
  }
  // 結び直しを取りやめる（記録を消す。やめる・通信の失敗では消さない）
  const discardResume = () => {
    create?.onDiscard?.()
    closeCreate()
  }

  // 候補の確認が失敗して止まっているとき（onRecheck があるとき）だけ出す
  const recheckButton = create?.onRecheck ? (
    <button
      type="button"
      onClick={create.onRecheck}
      className="text-xs text-gray-500 underline underline-offset-2 hover:text-gray-900"
    >
      もう一度確認する
    </button>
  ) : null

  // 作成の返事を処理する時点で、この組の記録が共有ストアから消えているか。props は描画のあとに届くので、getRelink があれば今の値を直接読む
  const isRelinkGone = (createdId: string) => {
    const current = create?.getRelink ? create.getRelink() : relinkRef.current
    return current !== undefined && current?.id !== createdId
  }

  const submitCreate = async () => {
    const trimmed = name.trim()
    // 結ぶ先の取引先がこの操作の間ずっと同じかを、始めた時点の id で確かめる
    const startedFor = accountId
    // 作れない理由（候補の確認中など）があるときは、作る操作だけ止める（作ったプロジェクトへ結び直すのは止めない）
    if (!create || startedFor == null || (!activeResume && (trimmed === '' || create.disabledReason != null)) || busyRef.current) return
    busyRef.current = true
    setBusy(true)
    setError(null)
    try {
      const result = activeResume ? await create.onCreate(activeResume.name, { id: activeResume.id, name: activeResume.name }) : await create.onCreate(trimmed)
      // 返事を待つ間に取引先が変わったときは、その結果をいまのフォームへ入れない
      if (accountIdRef.current !== startedFor) return
      if (result == null) {
        setCreating(false)
        setResume(null)
      } else if (typeof result === 'string') {
        setError(result)
      } else if (isRelinkGone(result.created.id)) {
        // 返事を待つ間に、外から同じ組が確定して結び直しの記録が消えていた。エラーも「結び直す」も出さず閉じる
        closeCreate()
      } else {
        setError(result.message)
        setResume({ ...result.created, accountId: startedFor })
      }
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  return (
    <section aria-label="プロジェクト" className="space-y-2">
      <div className="flex items-center gap-2">
        <h3 className="text-xs font-semibold text-gray-700">{isPending || isLoadingError ? 'プロジェクト' : `プロジェクト (${items.length})`}</h3>
        {canLink && (
          <button
            type="button"
            aria-label="プロジェクトを結ぶ"
            aria-expanded={linking}
            onClick={() => setLinking((v) => !v)}
            className="ml-auto p-1 rounded text-gray-500 hover:text-gray-900 hover:bg-gray-100 transition-colors"
          >
            <Plus />
          </button>
        )}
      </div>

      {canLink &&
        linking &&
        (candidates.length === 0 ? (
          <p className="text-xs text-gray-500">結べるプロジェクトがありません</p>
        ) : (
          <select
            aria-label="結ぶプロジェクト"
            autoFocus
            value=""
            onChange={(e) => {
              if (e.target.value === '') return
              setLinking(false)
              void onLink?.(e.target.value)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                setLinking(false)
              }
            }}
            className={`${INPUT_CLASS} border-dashed`}
          >
            <option value="">選んでください</option>
            {candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        ))}

      {isPending ? (
        <p className="text-xs text-gray-400">読み込み中…</p>
      ) : (
        <>
          {isLoadingError && (
            <div className="space-y-1">
              <p role="alert" className="text-xs text-gray-500">
                結んだプロジェクトを読み込めませんでした
              </p>
              {onReload && (
                <button
                  type="button"
                  onClick={onReload}
                  className="text-xs text-gray-500 underline underline-offset-2 hover:text-gray-900"
                >
                  もう一度読み込む
                </button>
              )}
            </div>
          )}
          {items.length === 0 ? (
            !isLoadingError && <p className="text-xs text-gray-400">結んだプロジェクトはまだありません</p>
          ) : (
            <ul className="space-y-1">
              {items.map((item) => (
                <li key={item.id} data-testid={`crm-account-project-row-${item.id}`} className="flex items-center gap-2 min-w-0">
                  {item.href ? (
                    <Link href={item.href} className="min-w-0 truncate text-sm text-indigo-ink hover:underline underline-offset-2">
                      {item.name}
                    </Link>
                  ) : (
                    <span className="min-w-0 truncate text-sm text-gray-400">{item.name}</span>
                  )}
                  {canUnlink && (
                    <button
                      type="button"
                      aria-label={`${item.name}を外す`}
                      disabled={item.pending}
                      onClick={() => void onUnlink?.(item.id)}
                      className="ml-auto p-1 rounded text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors flex-shrink-0 disabled:opacity-50 disabled:hover:bg-transparent disabled:cursor-default"
                    >
                      <XIcon />
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}

      {canCreate && create && (
        <div className="space-y-1.5">
          {!creating && (
            <>
              <button
                type="button"
                disabled={create.disabledReason != null && !storedResume}
                onClick={openCreate}
                className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors disabled:opacity-50 disabled:hover:bg-surface disabled:cursor-default"
              >
                {storedResume ? 'プロジェクトを結び直す' : 'プロジェクトを作る'}
              </button>
              {storedResume ? (
                <>
                  <p className="text-xs text-gray-500">{linkFailureMessage(storedResume.name)}</p>
                  {create.onDiscard && (
                    <button
                      type="button"
                      disabled={create.relinkPending}
                      onClick={discardResume}
                      className="text-xs text-gray-500 underline underline-offset-2 hover:text-gray-900 disabled:opacity-50"
                    >
                      このプロジェクトを結ばずに閉じる
                    </button>
                  )}
                </>
              ) : (
                create.disabledReason != null && (
                  <>
                    <p className="text-xs text-gray-500">{create.disabledReason}</p>
                    {recheckButton}
                  </>
                )
              )}
            </>
          )}
          {creating && (
            <form
              className="space-y-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                void submitCreate()
              }}
            >
              <input
                type="text"
                aria-label="プロジェクト名"
                autoFocus
                value={activeResume ? activeResume.name : name}
                disabled={activeResume != null}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape' && !busy) {
                    e.preventDefault()
                    closeCreate()
                  }
                }}
                className={INPUT_CLASS}
              />
              <div className="flex items-center gap-2">
                <button
                  type="submit"
                  disabled={busy || accountId == null || (activeResume != null && create.relinkPending === true) || (!activeResume && (name.trim() === '' || create.disabledReason != null))}
                  className="h-7 rounded-md px-2.5 text-xs font-medium bg-indigo-600 text-white hover:bg-indigo-500 transition-colors disabled:opacity-50 disabled:cursor-default"
                >
                  {busy ? (activeResume ? '結んでいます…' : '作っています…') : activeResume ? '結び直す' : '作る'}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={closeCreate}
                  className="h-7 rounded-md px-2.5 text-xs font-medium bg-surface text-gray-700 border border-gray-200 hover:bg-gray-50 transition-colors disabled:opacity-50"
                >
                  やめる
                </button>
                {activeResume && create.onDiscard && (
                  <button
                    type="button"
                    disabled={busy || create.relinkPending}
                    onClick={discardResume}
                    className="text-xs text-gray-500 underline underline-offset-2 hover:text-gray-900 disabled:opacity-50"
                  >
                    このプロジェクトを結ばずに閉じる
                  </button>
                )}
              </div>
              {!activeResume && create.disabledReason != null && (
                <>
                  <p className="text-xs text-gray-500">{create.disabledReason}</p>
                  {recheckButton}
                </>
              )}
              {error && (
                <p role="alert" className="text-xs text-red-600">
                  {error}
                </p>
              )}
            </form>
          )}
        </div>
      )}
    </section>
  )
}
