/**
 * 同じ行への保存が重なったときに、失敗した保存で「戻す値」を決める（一覧の楽観更新の戻し）。
 *
 * 行・項目ごとに、まだ返事の来ていない保存を送った順に覚える。値を見比べて決めると、
 * あとから同じ値を入れた保存（1 件ずつで B → まとめて変更で B）を見分けられず、成功した値を消してしまう。
 *
 * - 失敗した保存より後に、同じ項目の保存が成功していたら戻さない
 * - 後の保存がまだ返事待ちなら戻さず、戻す値（直す前の値）をその保存へ引き継ぐ
 * - どちらでもなければ、直す前の値に戻す
 */
interface PendingWrite {
  token: number
  /** 項目ごとの、この保存の直前の値 */
  previous: Map<string, unknown>
  /** 後の保存が成功して、もう戻さなくてよい項目 */
  superseded: Set<string>
}

const pending = new Map<string, PendingWrite[]>()
let nextToken = 0

const rowKey = (table: string, id: string) => `${table}:${id}`

/** 楽観更新で手元へ入れた直後に呼ぶ。previous は、この保存で書き換えた項目の直前の値 */
export function claimWrite(table: string, id: string, previous: object): number {
  nextToken += 1
  const key = rowKey(table, id)
  const list = pending.get(key) ?? []
  list.push({ token: nextToken, previous: new Map(Object.entries(previous)), superseded: new Set() })
  pending.set(key, list)
  return nextToken
}

function take(table: string, id: string, token: number): { entry: PendingWrite; later: PendingWrite[]; earlier: PendingWrite[] } | null {
  const key = rowKey(table, id)
  const list = pending.get(key)
  const index = list ? list.findIndex((w) => w.token === token) : -1
  if (!list || index < 0) return null
  const [entry] = list.splice(index, 1)
  if (list.length === 0) pending.delete(key)
  return { entry, earlier: list.slice(0, index), later: list.slice(index) }
}

/**
 * 保存が成功した。前に送ってまだ返事待ちの同じ項目は、失敗しても戻さない。
 * 返すのは、この保存で書いた項目のうち、あとの返事待ちの保存が触っていない項目。
 * これらは返ってきた行の値（DB に入った値）を手元へ取り込んでよい。通信中に一覧を読み直して古い値で
 * 上書きされていても、ここで直る（あとの保存が触っている項目は、その保存の楽観更新のほうが新しいので取り込まない）
 */
export function succeedWrite(table: string, id: string, token: number): string[] {
  const found = take(table, id, token)
  if (!found) return []
  const own: string[] = []
  for (const field of found.entry.previous.keys()) {
    for (const w of found.earlier) if (w.previous.has(field)) w.superseded.add(field)
    if (!found.later.some((w) => w.previous.has(field))) own.push(field)
  }
  return own
}

/** 返ってきた行から、succeedWrite が返した項目だけを抜き出す */
export function pickFields<T extends object>(row: T | null | undefined, fields: readonly string[]): Partial<T> {
  const out: Record<string, unknown> = {}
  if (!row) return out as Partial<T>
  for (const field of fields) {
    if (field in row) out[field] = (row as Record<string, unknown>)[field]
  }
  return out as Partial<T>
}

/** 保存が失敗した（送らずにやめたときも）。手元の行へ戻す項目と値を返す */
export function failWrite<T extends object = Record<string, unknown>>(table: string, id: string, token: number): Partial<T> {
  const found = take(table, id, token)
  const back: Record<string, unknown> = {}
  if (!found) return back as Partial<T>
  for (const [field, value] of found.entry.previous) {
    if (found.entry.superseded.has(field)) continue
    const heir = found.later.find((w) => w.previous.has(field))
    if (heir) heir.previous.set(field, value)
    else back[field] = value
  }
  return back as Partial<T>
}
