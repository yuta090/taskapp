'use client'

import { useState } from 'react'

export interface CrmConsentOrg {
  orgId: string
  orgName: string
  spaces: { spaceId: string; spaceName: string }[]
}

interface Props {
  /** 読める space を 1 つ以上持つ組織だけ（0 件の組織は親が外してから渡す） */
  orgs: CrmConsentOrg[]
}

/**
 * 営業データの同意画面の入力欄と送信ボタン（組織の選択・space のチェックボックス）。
 * 選んだ組織の space だけを並べる。できることの範囲は「見るだけ」（既定）か「見る＋書く」。
 * 「見る＋書く」でも、削除はできない（消す道具は外のチャットに出さない）。チェックは既定オフで、1 つも選ばないうちは「許可する」を押せない。
 * 押せなくするのは親切のためで、同意の受け口が 1 件ずつ確かめ直すのが本体。
 */
export function CrmConsentFields({ orgs }: Props) {
  const [orgId, setOrgId] = useState(orgs[0]?.orgId ?? '')
  const [checked, setChecked] = useState<Set<string>>(new Set())

  const org = orgs.find((o) => o.orgId === orgId) ?? orgs[0]

  const toggle = (spaceId: string) => {
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(spaceId)) next.delete(spaceId)
      else next.add(spaceId)
      return next
    })
  }

  return (
    <>
      <div>
        <label htmlFor="org_id" className="block text-sm font-medium text-gray-900">
          つなぐ組織
        </label>
        <select
          id="org_id"
          name="org_id"
          value={orgId}
          onChange={(e) => {
            setOrgId(e.target.value)
            setChecked(new Set())
          }}
          className="mt-1.5 w-full rounded-md border border-gray-300 bg-surface px-3 py-2 text-sm text-gray-900"
        >
          {orgs.map((o) => (
            <option key={o.orgId} value={o.orgId}>
              {o.orgName}
            </option>
          ))}
        </select>
        {orgs.length > 1 && (
          <p className="mt-1.5 text-xs text-gray-500">
            1つの接続で見られるのは、選んだ組織だけです。ほかの組織も使うなら、つなぎ先でもう1つ接続を作ってください。
          </p>
        )}
      </div>

      <fieldset>
        <legend className="block text-sm font-medium text-gray-900">できることの範囲</legend>
        <label className="mt-1.5 flex items-start gap-2 text-sm text-gray-700">
          <input type="radio" name="level" value="read" defaultChecked className="mt-1" />
          <span>
            見るだけ
            <span className="block text-xs text-gray-500">取引先・責任者・商談・リード・ToDo を読む</span>
          </span>
        </label>
        <label className="mt-2 flex items-start gap-2 text-sm text-gray-700">
          <input type="radio" name="level" value="write" className="mt-1" />
          <span>
            見る＋書く
            <span className="block text-xs text-gray-500">
              上に加えて、1 件ずつの作成・更新と、リードの取引開始ができる（選んだプロジェクトすべてで、あなたに書く権限が必要です）
            </span>
          </span>
        </label>
      </fieldset>

      <fieldset>
        <legend className="block text-sm font-medium text-gray-900">見せるプロジェクト</legend>
        <p className="mt-1 text-xs text-gray-500">チェックしたプロジェクトの営業データだけを渡します。</p>
        {org?.spaces.map((s) => (
          <label key={s.spaceId} className="mt-2 flex items-start gap-2 text-sm text-gray-700">
            <input
              type="checkbox"
              name="space_ids"
              value={s.spaceId}
              checked={checked.has(s.spaceId)}
              onChange={() => toggle(s.spaceId)}
              className="mt-1"
            />
            <span className="break-all">{s.spaceName}</span>
          </label>
        ))}
        <p className="mt-2 text-xs text-gray-500">
          どちらを選んでも、削除はできません。接続はいつでも解除できます。1つ以上選んでください。
        </p>
      </fieldset>

      <div className="flex gap-3 pt-1">
        <button
          type="submit"
          name="decision"
          value="approve"
          disabled={checked.size === 0}
          className="flex-1 rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
        >
          許可する
        </button>
        <button
          type="submit"
          name="decision"
          value="deny"
          className="flex-1 rounded-md border border-gray-300 bg-surface px-4 py-2 text-sm font-medium text-gray-700"
        >
          許可しない
        </button>
      </div>
    </>
  )
}
