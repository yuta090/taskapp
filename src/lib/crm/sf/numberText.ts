/**
 * 数の文字表記。書き出し（toCsv.ts）は指数表記（1e-7・1e+21）にしない。取り込み（fromSf.ts）が読める形（`-?\d+(\.\d+)?`）で出す。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 */

/** 数を指数表記にしない文字にする（取り込みの数値の形 `-?\d+(\.\d+)?` に収まる） */
export function plainNumberText(value: number): string {
  const text = String(value)
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text)
  if (!m) return text
  const [, sign, int, frac = '', exp] = m
  const digits = `${int}${frac}`
  const point = int.length + Number(exp)
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`
  if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}`
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`
}
