/**
 * Salesforce のログイン先・instance_url・ID の検査（純粋関数）。
 *
 * 裁定: .claude/handoffs/crm/pr20-sf-connection-decision.md
 * - ログイン先はホスト名だけを受ける。login. / test. / *.my.salesforce.com（my の前は 2 ラベルまで）。
 *   URL は https:// ＋ホスト名でこちらが組み立てる。ポート・パス・ユーザー情報は受けない。
 * - トークン応答の instance_url は https・.salesforce.com で終わる origin だけを受ける。
 * - SF の組織 ID・ユーザー ID は 18 桁にそろえる（15 桁と混ざると unique をすり抜ける）。
 * DB の check（supabase/migrations/*_crm_sf_connections.sql）と同じ形にそろえている。
 */

const LABEL = '[a-z0-9-]+'
const LOGIN_HOST_RE = new RegExp(
  `^(?:(?:login|test)\\.salesforce\\.com|${LABEL}(?:\\.${LABEL})?\\.my\\.salesforce\\.com)$`,
)
const SF_HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*\\.salesforce\\.com$`)

/** ログイン先のホスト名を検査し、小文字にそろえて返す。外れたら null */
export function parseLoginHost(input: string): string | null {
  if (typeof input !== 'string') return null
  const host = input.trim().toLowerCase()
  if (!LOGIN_HOST_RE.test(host)) return null
  return host
}

/** 検査済みのログイン先から、OAuth の土台の URL を組み立てる */
export function loginBaseUrl(host: string): string {
  return `https://${host}`
}

/** 文字列を URL として読み、https・ポート無し・ユーザー情報無し・.salesforce.com のホストなら URL を返す */
function parseSfHttpsUrl(input: string): URL | null {
  if (typeof input !== 'string' || input === '') return null
  let url: URL
  try {
    url = new URL(input)
  } catch {
    return null
  }
  if (url.protocol !== 'https:') return null
  if (url.port !== '' || url.username !== '' || url.password !== '') return null
  if (url.search !== '' || url.hash !== '') return null
  if (!SF_HOST_RE.test(url.hostname)) return null
  return url
}

/** トークン応答の instance_url を検査し、`https://<host>` の形で返す。外れたら null */
export function parseInstanceUrl(input: string): string | null {
  const url = parseSfHttpsUrl(input)
  if (!url) return null
  if (url.pathname !== '/' && url.pathname !== '') return null
  return `https://${url.hostname}`
}

const SUFFIX_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'

function suffixOf(id15: string): string {
  let out = ''
  for (let chunk = 0; chunk < 3; chunk++) {
    let bits = 0
    for (let i = 0; i < 5; i++) {
      const c = id15[chunk * 5 + i]
      if (c >= 'A' && c <= 'Z') bits |= 1 << i
    }
    out += SUFFIX_CHARS[bits]
  }
  return out
}

/** SF の ID を検査して 18 桁にそろえる。接頭辞（00D・005 など）・桁・末尾 3 文字が合わなければ null */
export function normalizeSfId(id: string, prefix: string): string | null {
  if (typeof id !== 'string') return null
  if (!/^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/.test(id)) return null
  if (!id.startsWith(prefix)) return null
  const id15 = id.slice(0, 15)
  const id18 = id15 + suffixOf(id15)
  if (id.length === 18 && id.slice(15).toUpperCase() !== id18.slice(15)) return null
  return id18
}

/** トークン応答の id（`https://<host>/id/<組織 ID>/<ユーザー ID>`）から、18 桁の組織 ID とユーザー ID を取る */
export function parseIdentityUrl(input: string): { sfOrgId: string; sfUserId: string } | null {
  const url = parseSfHttpsUrl(input)
  if (!url) return null
  const m = /^\/id\/([A-Za-z0-9]+)\/([A-Za-z0-9]+)$/.exec(url.pathname)
  if (!m) return null
  const sfOrgId = normalizeSfId(m[1], '00D')
  const sfUserId = normalizeSfId(m[2], '005')
  if (!sfOrgId || !sfUserId) return null
  return { sfOrgId, sfUserId }
}
