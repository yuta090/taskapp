import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'

/**
 * CRM の表（public.crm_*）を作る migration の歯止め。
 *
 * 1) `create table … public.crm_…` を含む migration は、末尾で
 *    `select public.crm_assert_catalog();` を呼ぶ（RLS・mfa・ポリシーの関数・権限・外部キー・
 *    トリガー・ビューを DB の中で確かめ、欠けがあれば migration ごと止める）。
 * 2) 作った crm_ 表は `crm_attach('public.<表>', …)` で取り付ける。取り付けない表は
 *    ATTACH_EXEMPT に名前を書く（ポリシーを手で書く表。チェックの表 crm_space_access と、
 *    本人だけの見方 crm_saved_views。crm_attach の標準のポリシーは「space の誰の行でも」になるため）。
 *    どちらも crm_assert_catalog が RLS・mfa・トリガー・外部キーを確かめる。
 *
 * 文字列で調べる簡易版。SQL のコメント（-- から行末）は除いてから探す。
 */

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'supabase/migrations')
const ATTACH_EXEMPT = new Set(['crm_space_access', 'crm_saved_views'])

type MigrationFile = { name: string; sql: string }

function stripComments(sql: string): string {
  return sql.replace(/--[^\n]*/g, '')
}

function createdCrmTables(sql: string): string[] {
  const re = /create\s+table\s+(?:if\s+not\s+exists\s+)?public\.(crm_[a-z0-9_]+)/gi
  return [...stripComments(sql).matchAll(re)].map((m) => m[1].toLowerCase())
}

function catalogViolations(files: MigrationFile[]): string[] {
  const out: string[] = []
  for (const f of files) {
    const tables = createdCrmTables(f.sql)
    if (tables.length === 0) continue
    const body = stripComments(f.sql)
    if (!/select\s+public\.crm_assert_catalog\s*\(\s*\)/i.test(body)) {
      out.push(`${f.name}: crm_assert_catalog() を呼んでいない`)
    }
    for (const t of tables) {
      if (ATTACH_EXEMPT.has(t)) continue
      const attach = new RegExp(`crm_attach\\s*\\(\\s*'public\\.${t}'`, 'i')
      if (!attach.test(body)) out.push(`${f.name}: ${t} を crm_attach していない`)
    }
  }
  return out
}

function readMigrations(): MigrationFile[] {
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((n) => n.endsWith('.sql') && !n.startsWith('._'))
    .sort()
    .map((name) => ({ name, sql: fs.readFileSync(path.join(MIGRATIONS_DIR, name), 'utf8') }))
}

describe('CRM の migration の歯止め', () => {
  const files = readMigrations()
  const crmFiles = files.filter((f) => createdCrmTables(f.sql).length > 0)

  it('crm_ の表を作る migration がある（検査が空振りしていない）', () => {
    expect(crmFiles.length).toBeGreaterThan(0)
    expect(crmFiles.flatMap((f) => createdCrmTables(f.sql))).toContain('crm_accounts')
  })

  it('いまの migration に違反が無い', () => {
    expect(catalogViolations(files)).toEqual([])
  })

  it('crm_assert_catalog() の呼び出しを消すと落ちる', () => {
    const f = crmFiles[0]
    const removed = f.sql.replace(/select\s+public\.crm_assert_catalog\s*\(\s*\)\s*;/gi, '')
    expect(removed).not.toBe(f.sql)
    expect(catalogViolations([{ name: f.name, sql: removed }])).toEqual([
      `${f.name}: crm_assert_catalog() を呼んでいない`,
    ])
  })

  it('呼び出しがコメントの中だけなら落ちる', () => {
    const sql = `create table public.crm_x (id uuid);\nselect public.crm_attach('public.crm_x'::regclass, 'write');\n-- select public.crm_assert_catalog();\n`
    expect(catalogViolations([{ name: 'x.sql', sql }])).toEqual(['x.sql: crm_assert_catalog() を呼んでいない'])
  })

  it('crm_attach していない表があると落ちる（許可リストの表は除く）', () => {
    const sql = `create table if not exists public.crm_space_access (id uuid);\ncreate table public.crm_leads (id uuid);\nselect public.crm_assert_catalog();\n`
    expect(catalogViolations([{ name: 'y.sql', sql }])).toEqual(['y.sql: crm_leads を crm_attach していない'])
  })

  it('いまの migration から crm_accounts の crm_attach を消すと落ちる', () => {
    const f = crmFiles.find((x) => createdCrmTables(x.sql).includes('crm_accounts'))!
    const removed = f.sql.replace(/select\s+public\.crm_attach\s*\(\s*'public\.crm_accounts'[^;]*;/gi, '')
    expect(removed).not.toBe(f.sql)
    expect(catalogViolations([{ name: f.name, sql: removed }])).toEqual([
      `${f.name}: crm_accounts を crm_attach していない`,
    ])
  })
})
