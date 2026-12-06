/**
 * ToDo のアラームの保存中の印（ToDo の id ごと）。
 *
 * 詳細パネルの state に持つと、保存中にパネルを閉じて開き直したときに印が消え、
 * 先に送ったオンの更新が後から届いて、最後に選んだオフを上書きする。
 * パネルの外（モジュール）に持ち、開き直しても保存が終わるまで操作できないようにする。
 */
import { useSyncExternalStore } from 'react'

let savingIds: ReadonlySet<string> = new Set()
const listeners = new Set<() => void>()

function emit() {
  for (const l of listeners) l()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function isReminderSaving(id: string): boolean {
  return savingIds.has(id)
}

/**
 * 保存を始める。すでに同じ ToDo の保存中なら false を返し、何もしない。
 * 終わったら（成功でも失敗でも）印を外す。
 */
export function runReminderSave(id: string, save: () => Promise<void> | void): boolean {
  if (savingIds.has(id)) return false
  savingIds = new Set(savingIds).add(id)
  emit()
  // save はその場で呼ぶ（楽観更新を 1 拍遅らせない）
  let pending: Promise<void>
  try {
    pending = Promise.resolve(save())
  } catch (e) {
    pending = Promise.reject(e)
  }
  pending
    .catch(() => {})
    .finally(() => {
      const next = new Set(savingIds)
      next.delete(id)
      savingIds = next
      emit()
    })
  return true
}

export function useReminderSaving(id: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => savingIds.has(id),
    () => false
  )
}

/** テスト用: 前のテストの保存中の印を消す */
export function resetReminderSaveLockForTests() {
  savingIds = new Set()
  emit()
}
