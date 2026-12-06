'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useCrmSearch } from '@/lib/hooks/useCrmSearch'
import {
  CRM_GLOBAL_SEARCH_KINDS,
  CRM_GLOBAL_SEARCH_PER_KIND,
  isGlobalSearchQuery,
  searchHitHref,
  trimSearchQuery,
} from '@/lib/crm/globalSearch'

interface SearchClientProps {
  orgId: string
  spaceId: string
}

/**
 * 営業の検索結果ページ（.../crm/search?q=）。Salesforce の検索結果に寄せて、
 * 種類ごとの節（見出しに件数）に結果の表を出す。名前を押すと、その種類のタブで Inspector を開く。
 * 検索語は URL の q（検索欄の Enter から来る）。待ちは入れない（打鍵ではなく URL で決まるため）。
 */
export function SearchClient({ orgId, spaceId }: SearchClientProps) {
  const searchParams = useSearchParams()
  const query = trimSearchQuery(searchParams.get('q') ?? '')
  const basePath = `/${orgId}/project/${spaceId}`
  const ready = isGlobalSearchQuery(query)
  const { grouped, isLoading, isError } = useCrmSearch(spaceId, query)

  const total = grouped ? CRM_GLOBAL_SEARCH_KINDS.reduce((n, meta) => n + grouped[meta.kind].length, 0) : 0

  return (
    <div className="flex-1 min-h-0 overflow-y-auto">
      <div className="px-5 py-4 max-w-5xl">
        <h2 className="text-sm font-semibold text-gray-900">{ready ? `「${query}」の検索結果` : '検索結果'}</h2>

        {!ready ? (
          <p className="mt-4 text-sm text-gray-500">2 文字以上の検索語を、上の検索欄に入れてください。</p>
        ) : isError ? (
          <p className="mt-4 text-sm text-gray-500">検索できませんでした。しばらくしてからもう一度お試しください。</p>
        ) : isLoading || !grouped ? (
          <p className="mt-4 text-sm text-gray-500">検索中...</p>
        ) : total === 0 ? (
          <p className="mt-4 text-sm text-gray-500">見つかりませんでした</p>
        ) : (
          <div className="mt-4 space-y-6">
            {CRM_GLOBAL_SEARCH_KINDS.map((meta) => {
              const hits = grouped[meta.kind]
              return (
                <section key={meta.kind} aria-labelledby={`crm-search-${meta.kind}`}>
                  <h3 id={`crm-search-${meta.kind}`} className="text-xs font-semibold text-gray-700">
                    {`${meta.label}（${hits.length}）`}
                  </h3>
                  {hits.length === 0 ? (
                    <p className="mt-2 text-xs text-gray-500">該当なし</p>
                  ) : (
                    <div className="mt-2 overflow-x-auto rounded-md border border-gray-200">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-gray-50 text-[11px] font-medium text-gray-500">
                          <tr>
                            {meta.columns.map((column) => (
                              <th key={column} scope="col" className="px-3 py-1.5 font-medium">
                                {column}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {hits.map((hit) => (
                            <tr key={hit.id} className="border-t border-gray-100 hover:bg-gray-50">
                              <td className="px-3 py-1.5">
                                <Link href={searchHitHref(basePath, hit)} className="text-indigo-ink hover:underline underline-offset-2">
                                  {hit.title}
                                </Link>
                              </td>
                              <td className="px-3 py-1.5 text-gray-700">{hit.subtitle}</td>
                              <td className="px-3 py-1.5 text-gray-700">{hit.extra}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                  {hits.length >= CRM_GLOBAL_SEARCH_PER_KIND && (
                    <p className="mt-1 text-[11px] text-gray-500">
                      上位 {CRM_GLOBAL_SEARCH_PER_KIND} 件を表示しています。検索語を足すと絞れます。
                    </p>
                  )}
                </section>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
