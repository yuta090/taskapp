import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * CRM の表に service role（RLS を通らない鍵）で触れる入口の許可リスト（PR21a）。
 * 裁定: .claude/handoffs/crm/pr21-sf-import-decision.md
 *
 * 新しく crm の表へ admin クライアントで触る入口を足すときは、ここに理由つきで足す。
 * 足し忘れるとこのテストが落ちる。ポータル・チャネル（外部から入る経路）は crm の表に触れてはいけない。
 */

const ROOT = join(__dirname, '..', '..', '..')

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name.startsWith('._')) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === '__tests__') continue
      walk(p, out)
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(p)
    }
  }
  return out
}

const files = walk(ROOT).map((p) => ({ path: relative(ROOT, p), text: readFileSync(p, 'utf8') }))
const importsAdmin = (text: string) => /from\s+['"]@\/lib\/supabase\/admin['"]/.test(text)

/** admin クライアントを import していて、CRM に関わるファイル（crm という語を含む） */
const adminCrmFiles = files.filter((f) => importsAdmin(f.text) && /crm/i.test(f.text)).map((f) => f.path).sort()

const ALLOWED = [
  // Salesforce 接続・同期（Cookie のルートだけ。裏の処理は connector 経路・操作した人つき）
  'app/api/crm/salesforce/callback/route.ts',
  'app/api/crm/salesforce/disconnect/route.ts',
  'app/api/crm/salesforce/dry-run/route.ts',
  'app/api/crm/salesforce/fields/route.ts',
  // 今すぐ同期（Cookie のルート）と定期の同期（cron。CRON_SECRET で確かめる）。書くのは crm_sf_apply だけ（PR21b）
  'app/api/crm/salesforce/sync-now/route.ts',
  'app/api/cron/crm-sf-sync/route.ts',
  // APIキー・MCP の OAuth: 営業機能の許可の付け外しに触れる（社内メンバー専用）
  'app/api/keys/user/route.ts',
  'lib/mcp/oauth/store.ts',
]

describe('CRM の表に触れる service role の入口', () => {
  it('admin クライアントを使う CRM 関係のファイルは、許可リストと一致する', () => {
    expect(adminCrmFiles).toEqual([...ALLOWED].sort())
  })

  it('同期の本体（lib/crm/sf-sync・lib/crm/sf）は admin を直接 import しない（クライアントは呼び出し側が渡す）', () => {
    const offenders = files
      .filter((f) => /^lib\/crm\/(sf-sync|sf)\//.test(f.path) && importsAdmin(f.text))
      .map((f) => f.path)
    expect(offenders).toEqual([])
  })

  it('ポータル・チャネル・Webhook の経路は crm_ の表に触れない', () => {
    const offenders = files
      .filter((f) => /^(app\/api\/portal|app\/portal|app\/\(portal\)|lib\/portal|lib\/channels|app\/api\/channels)\//.test(f.path))
      .filter((f) => /\bcrm_[a-z_]+/.test(f.text))
      .map((f) => f.path)
    expect(offenders).toEqual([])
  })

  it('許可リストのファイルは実在する（消えたものを残さない）', () => {
    const existing = new Set(files.map((f) => f.path))
    expect(ALLOWED.filter((p) => !existing.has(p))).toEqual([])
  })

  it('許可リストの crm のルートは Cookie の入口（routeGuard か接続のルートの順番）を通る', () => {
    for (const p of ['app/api/crm/salesforce/dry-run/route.ts', 'app/api/crm/salesforce/fields/route.ts', 'app/api/crm/salesforce/sync-now/route.ts']) {
      expect(files.find((f) => f.path === p)?.text).toContain('authorizeSfSyncRequest')
    }
  })

  it('cron の入口は CRON_SECRET で確かめてから admin クライアントを作る', () => {
    const text = files.find((f) => f.path === 'app/api/cron/crm-sf-sync/route.ts')?.text ?? ''
    expect(text).toContain('process.env.CRON_SECRET')
    expect(text.indexOf('process.env.CRON_SECRET')).toBeLessThan(text.indexOf('createAdminClient({'))
  })
})
