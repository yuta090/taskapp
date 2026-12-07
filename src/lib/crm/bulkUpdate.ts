/**
 * 一覧の選択モードでの一括変更（担当・フェーズ）。1 件ずつの更新を、選んだ行の分だけ呼ぶ。
 * 一括の RPC は作らない（設計書の「一括の操作は UI だけ」）。1 件ずつなので、楽観更新・失敗時の戻し・
 * change_log への記録は、Inspector で 1 件変えたときと同じ道を通る。
 * 同時に送る数は絞る（数百件を選んでも、通信を一度に投げない）。
 */
export interface BulkUpdateResult {
  /** 変更できた行（渡した順） */
  succeeded: string[]
  /** 変更できなかった行と理由（渡した順） */
  failed: Array<{ id: string; message: string }>
  /** 送る直前に対象から外れていて、送らなかった行（渡した順） */
  skipped: string[]
}

export const BULK_UPDATE_CONCURRENCY = 4

/**
 * 一度にまとめて変えられる行の数（Salesforce の一覧のまとめて編集と同じ 200 件）。
 * 1 件変えるごとに楽観更新で一覧を描き直すので、数千行を一度に変えると画面が固まる。それを防ぐ上限
 */
export const BULK_UPDATE_MAX = 200

export async function runBulkUpdate(
  ids: readonly string[],
  update: (id: string) => Promise<unknown>,
  {
    concurrency = BULK_UPDATE_CONCURRENCY,
    onProgress,
    shouldRun,
  }: {
    concurrency?: number
    onProgress?: (done: number) => void
    /** 送る直前に、まだ対象か確かめる（実行中に絞り込みで見えなくなった行を書き換えないため） */
    shouldRun?: (id: string) => boolean
  } = {}
): Promise<BulkUpdateResult> {
  const outcomes: Array<{ ok: true } | { ok: false; message: string } | { skipped: true }> = new Array(ids.length)
  let next = 0
  let done = 0

  const worker = async () => {
    while (next < ids.length) {
      const index = next
      next += 1
      if (shouldRun && !shouldRun(ids[index])) {
        outcomes[index] = { skipped: true }
        done += 1
        onProgress?.(done)
        continue
      }
      try {
        await update(ids[index])
        outcomes[index] = { ok: true }
      } catch (err) {
        // 更新関数が送る直前にやめた行は、失敗でなく「送らなかった」に数える
        if (err instanceof CrmUpdateSkipped) outcomes[index] = { skipped: true }
        else outcomes[index] = { ok: false, message: err instanceof Error && err.message ? err.message : '変更できませんでした' }
      }
      done += 1
      onProgress?.(done)
    }
  }

  const workers = Array.from({ length: Math.min(Math.max(1, concurrency), ids.length) }, () => worker())
  await Promise.all(workers)

  const result: BulkUpdateResult = { succeeded: [], failed: [], skipped: [] }
  ids.forEach((id, i) => {
    const outcome = outcomes[i]
    if ('skipped' in outcome) result.skipped.push(id)
    else if (outcome.ok) result.succeeded.push(id)
    else result.failed.push({ id, message: outcome.message })
  })
  return result
}

/** 1 件の更新関数に渡す指定（まとめて変更から呼ぶとき） */
export interface CrmUpdateOptions {
  /** 手元の一覧に無い行なら、何もせずに終わらせず失敗にする（まとめて変更で「変えられた」と数えないため） */
  requireRow?: boolean
  /**
   * 送る直前（前の保存の返事を待ったあと）に、まだ送ってよいか確かめる。false なら書かずに CrmUpdateSkipped を投げる
   * （まとめて変更のバーが消えた・行が対象から外れたあとに、待っていた行を送らないため）
   */
  shouldSend?: () => boolean
}

/** shouldSend が false で、送らずにやめたことを表す */
export class CrmUpdateSkipped extends Error {
  constructor() {
    super('送る前にやめました')
    this.name = 'CrmUpdateSkipped'
  }
}

/**
 * 保存に失敗したとき、楽観更新で入れた値を直す前に戻す。ただし、いまも自分が入れた値のままの項目だけ
 * （あとから同じ行に別の変更が入っていたら、その値を前の値で消さない）
 */
export function revertUnchanged<T extends object>(row: T, applied: Partial<T>, previous: Partial<T>): T {
  const next = { ...row }
  for (const key of Object.keys(previous) as Array<keyof T>) {
    if (Object.is(row[key], applied[key])) next[key] = previous[key] as T[keyof T]
  }
  return next
}

export const CRM_ROW_MISSING_MESSAGE = '一覧に無い行は変えられません（一覧を読み直してください）'
