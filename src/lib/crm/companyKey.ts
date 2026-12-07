/**
 * プロジェクトをまたいで「同じ会社」の取引先を寄せる鍵（PR18 の横断の顧客一覧）。
 * 法人番号（13 桁）があればそれで、無ければ正規化した取引先名で寄せる。純粋関数（React・ブラウザに依存しない）。
 */

/** 外す法人格（NFKC・空白除去・小文字化のあとの形）。長いものから先に照らす */
const ENTITY_WORDS = [
  '一般社団法人',
  '公益社団法人',
  '一般財団法人',
  '公益財団法人',
  '特定非営利活動法人',
  '株式会社',
  '有限会社',
  '合同会社',
  '合資会社',
  '合名会社',
  '(株)',
  '(有)',
  '(同)',
  '(資)',
  '(名)',
]

/** 全角半角・大文字小文字・空白をそろえ、先頭と末尾の法人格（前・後・略記）を外した名前。名前の途中の語は残す */
export function normalizeCompanyName(name: string): string {
  // NFKC で全角英数・全角かっこ・㈱ を半角の形にそろえる
  const base = name.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
  let out = base
  // 先頭・末尾の法人格だけを、動かなくなるまで外す（「株式会社東京（株）事業部」と「株式会社東京事業部」は別の会社）
  for (let changed = true; changed; ) {
    changed = false
    for (const word of ENTITY_WORDS) {
      if (out.length > word.length && out.startsWith(word)) {
        out = out.slice(word.length)
        changed = true
      } else if (out.length > word.length && out.endsWith(word)) {
        out = out.slice(0, out.length - word.length)
        changed = true
      }
    }
  }
  // 法人格だけの名前は、外すと空になるので元のまま使う
  return out || base
}

export interface CompanyKey {
  key: string
  /** corporate = 法人番号で寄せた / name = 名前だけで寄せた（同名の別会社がありうる） */
  by: 'corporate' | 'name'
}

/** 取引先 1 行の寄せる鍵。名前も空なら null */
export function companyKey(row: { name: string | null; corporate_number: string | null }): CompanyKey | null {
  const digits = (row.corporate_number ?? '').normalize('NFKC').replace(/[\s-]/g, '')
  if (/^\d{13}$/.test(digits)) return { key: `cn:${digits}`, by: 'corporate' }
  const name = normalizeCompanyName(row.name ?? '')
  return name ? { key: `nm:${name}`, by: 'name' } : null
}
