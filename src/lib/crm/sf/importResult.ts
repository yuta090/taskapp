/**
 * rpc_crm_import の返り値の読み取りと、失敗の理由を日本語にする文。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 * 行の message は DB が決めた短い名前（not_found など）か Postgres の原文。名前は日本語にし、
 * 原文は code（SQLSTATE）で言い換える。どちらでもなければ原文のまま出す。
 */

/** 1 回に取り込める行数（DB の上限と同じ。分けて送ると「1 行でも失敗したら何も入らない」を守れない） */
export const IMPORT_MAX_ROWS = 2000

export interface ImportRowError {
  /** 送った行の番号（1 から） */
  row: number
  code: string
  message: string
}

export interface ImportResult {
  inserted: number
  updated: number
  /** 先頭 200 件まで */
  errors: ImportRowError[]
  committed: boolean
}

const REF_LABELS: Record<string, string> = {
  parent_ref: '親取引先',
  account_ref: '取引先',
  what_account_ref: '関連先の取引先',
  what_opportunity_ref: '関連先の商談',
  who_contact_ref: '責任者',
  who_lead_ref: 'リード',
}

const CODE_TEXT: Record<string, string> = {
  '22P02': '値の形が違います',
  '22007': '値の形が違います',
  '22008': '値の形が違います',
  '22001': '値が長すぎます',
  '22003': '数値が大きすぎます',
  '23502': '必須の項目が空です',
  '23503': 'つながる先（担当者など）が見つかりません',
  '23505': 'すでにある値と重なっています',
  '23514': '決まりに合わない値です',
  '42501': 'この列は書けません',
}

/** 移す先に無い名前（フェーズ・リード状況・ToDo の状況）を指す外部キー。メッセージに制約の名前が入る */
const FK_TEXT: ReadonlyArray<readonly [string, string]> = [
  ['crm_opportunities_stage_fkey', '商談のフェーズが、この space にありません（設定でフェーズを追加するか、名前を合わせてください）'],
  ['crm_leads_status_fkey', 'リードの状況が、この space にありません（設定でリード状況を追加するか、名前を合わせてください）'],
  ['crm_activities_status_fkey', 'ToDo の状況が、この space にありません（設定で ToDo の状況を追加するか、名前を合わせてください）'],
]

/** 行ごとの失敗の理由を、画面に出す日本語にする */
export function describeImportError(code: string, message: string): string {
  if (message === 'not_found') return 'Id に合う行がありません'
  if (message === 'match_value_missing') return '照合に使う値が空です'
  if (message === 'match_ambiguous') return '照合で複数の行に当たり、1 行に決まりません'

  const unknown = /^unknown_column:(.+)$/.exec(message)
  if (unknown) return `取り込めない列があります（${unknown[1]}）`
  const ref = /^ref_(not_found|ambiguous):(.+)$/.exec(message)
  if (ref) {
    const label = REF_LABELS[ref[2]] ?? ref[2]
    return ref[1] === 'not_found' ? `${label}が見つかりません` : `${label}が複数見つかり、1 つに決まりません`
  }

  if (code === '23503') {
    const fk = FK_TEXT.find(([name]) => message.includes(name))
    if (fk) return fk[1]
  }

  if (CODE_TEXT[code]) return CODE_TEXT[code]
  return message !== '' ? message : '不明なエラー'
}

/** 呼び出し全体の失敗（行ごとではなく、RPC が例外を返したとき） */
export function describeImportFailure(error: { code?: string; message?: string } | null | undefined): string {
  if (error?.code === '42501') return '取り込みの権限がありません（編集のチェックが要ります）'
  if (error?.code === '22023' && /too many rows/.test(error.message ?? '')) {
    return `1 回に取り込めるのは ${IMPORT_MAX_ROWS.toLocaleString('ja-JP')} 行までです`
  }
  return error?.message ? error.message : '取り込みに失敗しました'
}

/** RPC の返り値（jsonb）を、欠けた値を埋めて取り出す */
export function parseImportResult(data: unknown): ImportResult {
  const obj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
  const errors = Array.isArray(obj.errors) ? obj.errors : []
  return {
    inserted: typeof obj.inserted === 'number' ? obj.inserted : 0,
    updated: typeof obj.updated === 'number' ? obj.updated : 0,
    errors: errors.map((e) => {
      const r = (e ?? {}) as Record<string, unknown>
      return { row: Number(r.row ?? 0), code: String(r.code ?? ''), message: String(r.message ?? '') }
    }),
    committed: obj.committed === true,
  }
}
