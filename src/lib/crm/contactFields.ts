/**
 * 責任者の DB の生成列（name・phone_digits）と同じ形を、手元で作る関数。
 * 楽観的な行（通信の前に画面へ出す行）に入れるだけで、本物の値は DB の返事で置き換わる。
 *
 * スマホアプリからも共有されうる `src/lib` に置くので、React・Next.js・ブラウザに依存しない。
 */

/** DB: last_name || coalesce(' ' || first_name, '')。名が空文字だと末尾に空白が付くので、呼び出し側は空を null にして渡す */
export function buildContactName(lastName: string, firstName: string | null | undefined): string {
  return firstName == null ? lastName : `${lastName} ${firstName}`
}

/** DB: regexp_replace(coalesce(phone,'') || ' ' || coalesce(mobile_phone,''), '[^0-9 ]', '', 'g') */
export function buildContactPhoneDigits(phone: string | null | undefined, mobilePhone: string | null | undefined): string {
  return `${phone ?? ''} ${mobilePhone ?? ''}`.replace(/[^0-9 ]/g, '')
}

/** 入力欄の値を保存する形にする。空・空白だけは null（空文字のまま保存しない）、それ以外は前後の空白を取る */
export function nullIfBlank(value: string | null | undefined): string | null {
  if (value == null) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}
