'use client'

import { CaretDown, CaretUp } from '@phosphor-icons/react'
import type { CrmSort, SortDir } from '@/lib/crm/listSort'

/**
 * 一覧の見出しの 1 列。押すとその列で並べ替える（同じ列をもう一度押すと向きが逆になる）。
 * 並べている列には矢印を出し、aria-sort で読み上げにも伝える
 */
export function SortHeaderCell<K extends string>({
  label,
  sortKey,
  defaultDir,
  sort,
  onSort,
  className = '',
  alignRight = false,
}: {
  label: string
  sortKey: K
  defaultDir: SortDir
  sort: CrmSort<K> | null
  onSort: (key: K, defaultDir: SortDir) => void
  className?: string
  alignRight?: boolean
}) {
  const active = sort?.key === sortKey
  const ariaSort = active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'
  const buttonLabel = active ? `${label}（${sort.dir === 'asc' ? '昇順' : '降順'}で並べています）` : `${label}で並べ替え`
  const Icon = active && sort.dir === 'asc' ? CaretUp : CaretDown
  return (
    <span role="columnheader" aria-sort={ariaSort} className={`min-w-0 ${className}`}>
      <button
        type="button"
        aria-label={buttonLabel}
        data-testid={`crm-sort-${sortKey}`}
        onClick={() => onSort(sortKey, defaultDir)}
        className={`flex w-full min-w-0 items-center gap-0.5 hover:text-gray-900 transition-colors ${
          alignRight ? 'justify-end' : ''
        } ${active ? 'text-gray-900' : ''}`}
      >
        <span className="truncate">{label}</span>
        <Icon aria-hidden weight="bold" className={`shrink-0 text-2xs ${active ? '' : 'invisible'}`} />
      </button>
    </span>
  )
}
