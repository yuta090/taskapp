import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * mcp_crm_write_hits（CRM の MCP の書き込み回数の数え）に、二要素認証の RESTRICTIVE ポリシーを足す migration の回帰。
 *
 * 20261206160000_crm_mcp_write.sql で表を作ったとき、全 RLS 表に付けるはずの
 * mfa_required_when_enrolled を付け忘れていた（scripts/verify-migrations-from-scratch.sh の検査に当たる）。
 * 実 PostgreSQL に流す基盤は無いので（mobilePushTokensMigration.test.ts と同じ注記）、文の形を固定する。
 */

const migrationsDir = join(process.cwd(), 'supabase/migrations')
const migrationFiles = readdirSync(migrationsDir).filter(
  (name) => name.endsWith('_crm_write_hits_mfa.sql') && !name.startsWith('._')
)

describe('mcp_crm_write_hits の二要素認証ポリシーの migration', () => {
  it('ファイルはちょうど1つで、名前は秒精度の14桁で始まる', () => {
    expect(migrationFiles).toHaveLength(1)
    expect(migrationFiles[0]).toMatch(/^\d{14}_crm_write_hits_mfa\.sql$/)
  })

  const sql = migrationFiles.length === 1 ? readFileSync(join(migrationsDir, migrationFiles[0]), 'utf8') : ''
  // コメントを除き、空白を 1 つにそろえて、文ごとに分ける
  const statements = sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join(' ')
    .toLowerCase()
    .split(';')
    .map((stmt) => stmt.replace(/\s+/g, ' ').trim())
    .filter((stmt) => stmt.length > 0)

  it('文はこの 3 つだけで、この順に並ぶ（ロック待ちの上限 → 消す → 作る）', () => {
    // 逆順だと初回はポリシーが消えたまま終わる。余計な権限・RLS の変更もここで弾く
    expect(statements).toEqual([
      "set local lock_timeout = '3s'",
      'drop policy if exists mfa_required_when_enrolled on public.mcp_crm_write_hits',
      'create policy mfa_required_when_enrolled on public.mcp_crm_write_hits as restrictive for all to authenticated ' +
        'using ((select public.mfa_satisfied())) with check ((select public.mfa_satisfied()))',
    ])
  })
})
