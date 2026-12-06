/**
 * CSV の取り込み用の読み取り（RFC 4180）と、文字コードの判定。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない
 * （TextDecoder は Node・ブラウザ・React Native のどこにもある）。
 */

/** 1 行目から BOM（U+FEFF）を外す */
function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * CSV の文字列を、行 × セルの配列にする。
 * - 引用符で囲んだセルの中のカンマ・改行・"" （引用符 1 つ）をそのまま読む
 * - 改行は CRLF・LF・CR のどれでも
 * - 末尾の空行は行にしない（途中の空行は [''] として残す。行番号がずれないように）
 * - 閉じていない引用符は、最後までを 1 つのセルとして読む
 * - options.maxRows を渡すと、その行数（見出しを含む）に達した時点で読むのをやめる。
 *   取り込める行数を超える大きいファイルで、画面を長く止めないため
 */
export function parseCsv(input: string, options: { maxRows?: number } = {}): string[][] {
  const maxRows = options.maxRows ?? Infinity
  const text = stripBom(input)
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let i = 0

  const endCell = () => {
    row.push(cell)
    cell = ''
  }
  const endRow = () => {
    endCell()
    rows.push(row)
    row = []
  }

  while (i < text.length && rows.length < maxRows) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"'
          i += 2
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      cell += ch
      i += 1
      continue
    }
    if (ch === '"' && cell === '') {
      inQuotes = true
      i += 1
    } else if (ch === ',') {
      endCell()
      i += 1
    } else if (ch === '\r') {
      endRow()
      i += text[i + 1] === '\n' ? 2 : 1
    } else if (ch === '\n') {
      endRow()
      i += 1
    } else {
      cell += ch
      i += 1
    }
  }
  // 最後の行に改行が無いとき、または開いたままの引用符のとき
  if (rows.length < maxRows && (cell !== '' || row.length > 0)) endRow()

  // 末尾の空行（セルが 1 つで空）を落とす
  while (rows.length > 0) {
    const last = rows[rows.length - 1]
    if (last.length === 1 && last[0] === '') rows.pop()
    else break
  }
  return rows
}

export interface DecodedCsv {
  text: string
  encoding: 'utf-8' | 'shift_jis'
}

/**
 * ファイルのバイト列を文字列にする。BOM 付き UTF-8 は BOM を外す。
 * UTF-8 として読めなければ Shift_JIS（Excel の「CSV」で保存したもの）として読む。
 */
export function decodeCsvBytes(bytes: Uint8Array): DecodedCsv {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { text: stripBom(text), encoding: 'utf-8' }
  } catch {
    return { text: new TextDecoder('shift_jis').decode(bytes), encoding: 'shift_jis' }
  }
}
