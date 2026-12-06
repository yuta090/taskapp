/**
 * CSV インジェクション対策（書き出しで付ける `'` と、取り込みで外す処理）。
 * 書き出し（toCsv.ts）と取り込み（fromSf.ts）が同じ規則を使うための 1 か所。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 *
 * 数式として読まれうる先頭の文字: `=` `+` `-` `@` タブ・CR・LF と、全角の `＝` `＋` `－` `＠`
 * （日本語環境の表計算ソフトが数式として読むことがある）。
 * 書き出しは、その前に `'` が何個あっても先頭に 1 つ足し、取り込みは 1 つ外す（往復で元の値に戻る）。
 */
const TRIGGER_CHARS = '=+\\-@\\t\\r\\n＝＋－＠'

const NEEDS_QUOTE = new RegExp(`^'*[${TRIGGER_CHARS}]`)
const WAS_QUOTED = new RegExp(`^'+[${TRIGGER_CHARS}]`)

/** 先頭が数式として読まれる文字（その前に ' が何個あってもよい）の文字列に、先頭の ' を付ける */
export function escapeCsvInjection(value: string): string {
  return NEEDS_QUOTE.test(value) ? `'${value}` : value
}

/** 書き出しが付けた先頭の ' を 1 つ外す。`'abc` のような、数式の文字が続かない値は変えない */
export function unescapeCsvInjection(value: string): string {
  return WAS_QUOTED.test(value) ? value.slice(1) : value
}
