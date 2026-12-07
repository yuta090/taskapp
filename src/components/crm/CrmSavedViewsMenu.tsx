'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BookmarkSimple, CaretDown, Check, ArrowsClockwise, X } from '@phosphor-icons/react'
import { toast } from 'sonner'
import { useCrmSavedViews, SavedViewNotDeletedError, SavedViewNotUpdatedError } from '@/lib/hooks/useCrmSavedViews'
import { replaceQuery } from '@/components/crm/replaceQuery'
import { notifyUrlSearchChanged } from '@/components/crm/urlSearchStore'
import {
  SAVED_VIEW_NAME_MAX,
  isSameViewFilters,
  normalizeSavedViewName,
  savedViewErrorMessage,
  viewQueryPatch,
  type SavedViewFilters,
  type SavedViewSobject,
} from '@/lib/crm/savedViews'

interface CrmSavedViewsMenuProps {
  spaceId: string
  orgId: string
  meId: string | null
  sobject: SavedViewSobject
  /**
   * 一覧が今表示に使っている条件（pickViewFilters で拾ったもの）。保存・上書き・今の見方の判定に使う。
   * URL からは読まない（URL だけ外から変わったとき、一覧の表示と食い違うため）
   */
  current: SavedViewFilters
  /**
   * 見方を当てる。キー → 値（null は既定に戻す）。並べ方（sort）はこの部品が URL に書くので、
   * 一覧は sort 以外のキー（担当・状況など）を自分の状態と URL に入れる
   */
  onApply: (patch: Record<string, string | null>) => void
}

/**
 * 一覧の「見方」メニュー。今の絞り込み・並べ方に名前を付けて残し、選ぶと当てる（本人だけのもの）。
 * 今の条件は一覧から受け取る。モーダルにはしない（押した場所の下に開くだけ）
 */
export function CrmSavedViewsMenu({ spaceId, orgId, meId, sobject, current, onApply }: CrmSavedViewsMenuProps) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  // 開いていない間も、ボタンに今の見方の名前を出すので読む（一覧の全件より小さい・30 件まで）
  const { views, isLoading, isLoadingError, refetch, createView, updateViewFilters, deleteView } = useCrmSavedViews({ spaceId, orgId, meId, sobject })
  const activeId = useMemo(() => views.find((v) => isSameViewFilters(v.filters, current))?.id ?? null, [views, current])
  const activeName = views.find((v) => v.id === activeId)?.name ?? null

  const close = useCallback(() => {
    setOpen(false)
    setError(null)
  }, [])

  useEffect(() => {
    if (!open) return
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) close()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('mousedown', onMouseDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onMouseDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, close])

  const apply = useCallback(
    (filters: Record<string, unknown>) => {
      const patch = viewQueryPatch(sobject, filters)
      onApply(patch)
      replaceQuery('sort', patch.sort ?? null)
      notifyUrlSearchChanged()
      close()
    },
    [sobject, onApply, close]
  )

  const save = useCallback(async () => {
    if (saving || isLoading || isLoadingError) return
    const name = normalizeSavedViewName(draft)
    if (!name) {
      setError(`名前は 1〜${SAVED_VIEW_NAME_MAX} 文字で入れてください`)
      return
    }
    setSaving(true)
    setError(null)
    try {
      await createView(name, current)
      setDraft('')
    } catch (e) {
      setError(savedViewErrorMessage(e))
    } finally {
      setSaving(false)
    }
  }, [saving, isLoading, isLoadingError, draft, createView, current])

  const overwrite = useCallback(
    async (id: string) => {
      try {
        await updateViewFilters(id, current)
      } catch (e) {
        toast.error(e instanceof SavedViewNotUpdatedError ? '見方はもう無いか、上書きする権限がありません' : savedViewErrorMessage(e))
      }
    },
    [updateViewFilters, current]
  )

  const remove = useCallback(
    async (id: string) => {
      try {
        await deleteView(id)
      } catch (e) {
        toast.error(e instanceof SavedViewNotDeletedError ? '見方はもう無いか、消す権限がありません' : '見方を消せませんでした')
      }
    },
    [deleteView]
  )

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-haspopup="true"
        aria-expanded={open}
        onClick={() => (open ? close() : setOpen(true))}
        className="h-7 max-w-[12rem] inline-flex items-center gap-1 px-2 text-xs font-medium text-gray-700 bg-surface border border-gray-200 rounded-md hover:bg-gray-50"
      >
        <BookmarkSimple className="shrink-0 text-gray-500" aria-hidden />
        <span className="truncate">{activeName ?? '見方'}</span>
        {activeName && <span className="sr-only">（見方）</span>}
        <CaretDown className="shrink-0 text-gray-400" aria-hidden />
      </button>

      {open && (
        <div className="absolute left-0 top-full mt-1 z-30 w-72 bg-surface border border-gray-200 rounded-lg shadow-lg">
          {isLoading ? (
            <p className="px-3 py-3 text-xs text-gray-500">読み込み中…</p>
          ) : isLoadingError ? (
            <div className="flex items-center justify-between gap-2 px-3 py-3">
              <p role="alert" className="text-xs text-red-600">
                見方を読み込めませんでした
              </p>
              <button
                type="button"
                onClick={() => void refetch()}
                className="shrink-0 h-7 px-2.5 text-xs font-medium text-gray-700 bg-surface border border-gray-200 rounded-md hover:bg-gray-50"
              >
                読み直す
              </button>
            </div>
          ) : views.length === 0 ? (
            <p className="px-3 py-3 text-xs text-gray-500">保存した見方はまだありません</p>
          ) : (
            <ul className="max-h-72 overflow-y-auto py-1">
              {views.map((v) => {
                const active = v.id === activeId
                return (
                  <li key={v.id} className="group flex items-center gap-1 px-1">
                    <button
                      type="button"
                      aria-current={active ? 'true' : undefined}
                      onClick={() => apply(v.filters)}
                      className={`flex-1 min-w-0 flex items-center gap-1.5 h-8 px-2 text-left text-xs rounded-md hover:bg-gray-50 ${
                        active ? 'text-indigo-ink font-medium' : 'text-gray-700'
                      }`}
                    >
                      <Check className={`shrink-0 ${active ? '' : 'invisible'}`} aria-hidden />
                      <span className="truncate">{v.name}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`「${v.name}」を今の条件で上書き`}
                      title="今の条件で上書き"
                      onClick={() => void overwrite(v.id)}
                      className="shrink-0 h-7 w-7 inline-flex items-center justify-center text-gray-400 rounded-md hover:bg-gray-100 hover:text-gray-700"
                    >
                      <ArrowsClockwise aria-hidden />
                    </button>
                    <button
                      type="button"
                      aria-label={`「${v.name}」を消す`}
                      title="消す"
                      onClick={() => void remove(v.id)}
                      className="shrink-0 h-7 w-7 inline-flex items-center justify-center text-gray-400 rounded-md hover:bg-gray-100 hover:text-gray-700"
                    >
                      <X aria-hidden />
                    </button>
                  </li>
                )
              })}
            </ul>
          )}

          <div className="border-t border-gray-100 p-2">
            <p className="mb-1 text-[11px] text-gray-500">今の絞り込みと並べ方を保存</p>
            <div className="flex items-center gap-1">
              <input
                type="text"
                aria-label="見方の名前"
                placeholder="名前（例: 今月の受注）"
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value)
                  setError(null)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void save()
                  }
                }}
                className="flex-1 min-w-0 h-7 px-2 text-xs text-gray-900 bg-surface border border-gray-200 rounded-md focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
              />
              <button
                type="button"
                onClick={() => void save()}
                disabled={saving || isLoading || isLoadingError}
                className="shrink-0 h-7 px-2.5 text-xs font-medium text-white bg-indigo-600 rounded-md hover:bg-indigo-700 disabled:opacity-50"
              >
                保存
              </button>
            </div>
            {error && (
              <p role="alert" className="mt-1 text-[11px] text-red-600">
                {error}
              </p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
