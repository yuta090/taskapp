'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { MagnifyingGlass } from '@phosphor-icons/react'
import { useDebouncedValue } from '@/lib/hooks/useDebouncedValue'
import { useCrmSearch } from '@/lib/hooks/useCrmSearch'
import {
  CRM_GLOBAL_SEARCH_DEBOUNCE_MS,
  CRM_GLOBAL_SEARCH_KINDS,
  isGlobalSearchQuery,
  searchHitHref,
  searchPageHref,
  trimSearchQuery,
} from '@/lib/crm/globalSearch'

interface CrmSearchBoxProps {
  orgId: string
  spaceId: string
}

/**
 * 営業のタブの行の右にある検索欄。取引先・責任者・リード・商談を種類をまたいで探す（rpc_crm_search）。
 * 打ってから 250ms 待って検索し、下にドロップダウン（モーダルにしない）で種類ごとの上位を出す。
 * 行を押すとその種類のタブへ移って Inspector を開く。Enter で検索結果ページ（.../crm/search）へ。
 * 画面の移動は押したときだけで、検索中の画面は動かさない。
 */
export function CrmSearchBox({ orgId, spaceId }: CrmSearchBoxProps) {
  const router = useRouter()
  const basePath = `/${orgId}/project/${spaceId}`
  const [value, setValue] = useState('')
  const [open, setOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)

  const query = trimSearchQuery(value)
  const ready = isGlobalSearchQuery(query)
  // 待つ間も、短い語は検索しない（hook は 2 文字未満では通信しない）
  const settled = useDebouncedValue(query, CRM_GLOBAL_SEARCH_DEBOUNCE_MS)
  const { grouped, isLoading, isError, isPlaceholderData } = useCrmSearch(spaceId, ready ? settled : '')

  // 欄の外を押したら閉じる
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  // 打ち終わるまで・前の検索語の結果が残っている間は、「見つかりませんでした」と言わない
  const waiting = ready && (settled !== query || isLoading || isPlaceholderData)
  const total = grouped ? CRM_GLOBAL_SEARCH_KINDS.reduce((n, meta) => n + grouped[meta.kind].length, 0) : 0

  let body: React.ReactNode
  if (!ready) {
    body = <p className="px-3 py-3 text-xs text-gray-500">2 文字以上で検索します</p>
  } else if (isError) {
    body = <p className="px-3 py-3 text-xs text-gray-500">検索できませんでした。しばらくしてからもう一度お試しください。</p>
  } else if (!grouped || (waiting && total === 0)) {
    body = <p className="px-3 py-3 text-xs text-gray-500">検索中...</p>
  } else if (total === 0) {
    body = <p className="px-3 py-3 text-xs text-gray-500">見つかりませんでした</p>
  } else {
    body = (
      <div className={waiting ? 'opacity-60' : undefined}>
        {CRM_GLOBAL_SEARCH_KINDS.map((meta) => {
          const hits = grouped[meta.kind]
          if (hits.length === 0) return null
          return (
            <section key={meta.kind} aria-label={meta.label}>
              <h3 className="px-3 pt-2 pb-1 text-[11px] font-medium text-gray-500">{meta.label}</h3>
              <ul>
                {hits.map((hit) => (
                  <li key={hit.id}>
                    <Link
                      href={searchHitHref(basePath, hit)}
                      onClick={() => setOpen(false)}
                      className="flex items-center gap-2 px-3 py-1.5 text-xs hover:bg-gray-50 transition-colors"
                    >
                      <span className="text-gray-900 font-medium truncate">{hit.title}</span>
                      <span className="ml-auto text-gray-500 truncate flex-shrink-0 max-w-[50%]">
                        {[hit.subtitle, hit.extra].filter((text) => text !== '').join(' · ')}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
      </div>
    )
  }

  return (
    <div ref={containerRef} className="relative">
      <div className="relative">
        <MagnifyingGlass className="absolute left-2 top-1/2 -translate-y-1/2 text-sm text-gray-400 pointer-events-none" aria-hidden />
        <input
          type="search"
          role="searchbox"
          aria-label="営業を検索"
          placeholder="営業を検索..."
          autoComplete="off"
          value={value}
          onChange={(e) => {
            setValue(e.target.value)
            setOpen(true)
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              setOpen(false)
              return
            }
            // 日本語の変換を確定する Enter では動かさない
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              if (!ready) return
              setOpen(false)
              router.push(searchPageHref(basePath, query))
            }
          }}
          className="w-44 md:w-64 h-7 pl-7 pr-2 text-xs text-gray-900 bg-surface border border-gray-200 rounded-md placeholder:text-gray-400 hover:border-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500/40 focus:border-indigo-500"
        />
      </div>

      {open && value.trim() !== '' && (
        <div
          data-testid="crm-search-dropdown"
          className="absolute right-0 top-full mt-1 z-30 w-80 md:w-96 max-h-96 overflow-y-auto rounded-md border border-gray-200 bg-surface shadow-lg"
        >
          {body}
          {ready && (
            <Link
              href={searchPageHref(basePath, query)}
              onClick={() => setOpen(false)}
              className="block px-3 py-2 border-t border-gray-100 text-xs text-indigo-ink hover:bg-gray-50 transition-colors"
            >
              すべての結果を見る（Enter）
            </Link>
          )}
        </div>
      )}
    </div>
  )
}
