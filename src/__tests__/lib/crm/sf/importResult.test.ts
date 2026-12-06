import { describe, expect, it } from 'vitest'
import {
  IMPORT_MAX_ROWS,
  describeImportError,
  describeImportFailure,
  parseImportResult,
} from '@/lib/crm/sf/importResult'

describe('describeImportError', () => {
  it('DB の決まった message を日本語にする', () => {
    expect(describeImportError('P0002', 'not_found')).toBe('Id に合う行がありません')
    expect(describeImportError('23502', 'match_value_missing')).toBe('照合に使う値が空です')
    expect(describeImportError('21000', 'match_ambiguous')).toBe('照合で複数の行に当たり、1 行に決まりません')
    expect(describeImportError('42703', 'unknown_column:foo_bar')).toBe('取り込めない列があります（foo_bar）')
  })

  it('参照: どの参照かを日本語で言う', () => {
    expect(describeImportError('P0002', 'ref_not_found:parent_ref')).toBe('親取引先が見つかりません')
    expect(describeImportError('P0002', 'ref_not_found:account_ref')).toBe('取引先が見つかりません')
    expect(describeImportError('P0002', 'ref_not_found:what_account_ref')).toBe('関連先の取引先が見つかりません')
    expect(describeImportError('P0002', 'ref_not_found:what_opportunity_ref')).toBe('関連先の商談が見つかりません')
    expect(describeImportError('P0002', 'ref_not_found:who_contact_ref')).toBe('責任者が見つかりません')
    expect(describeImportError('P0002', 'ref_not_found:who_lead_ref')).toBe('リードが見つかりません')
    expect(describeImportError('21000', 'ref_ambiguous:account_ref')).toBe('取引先が複数見つかり、1 つに決まりません')
  })

  it('Postgres のコード: 値の形・決まり・書けない列', () => {
    expect(describeImportError('22P02', 'invalid input syntax for type date: "来月"')).toBe('値の形が違います')
    expect(describeImportError('22007', 'x')).toBe('値の形が違います')
    expect(describeImportError('22008', 'x')).toBe('値の形が違います')
    expect(describeImportError('23514', 'x')).toBe('決まりに合わない値です')
    expect(describeImportError('42501', 'x')).toBe('この列は書けません')
    expect(describeImportError('23502', 'null value in column "name"')).toBe('必須の項目が空です')
    expect(describeImportError('22001', 'x')).toBe('値が長すぎます')
    expect(describeImportError('22003', 'x')).toBe('数値が大きすぎます')
    expect(describeImportError('23505', 'x')).toBe('すでにある値と重なっています')
    expect(describeImportError('23503', 'x')).toBe('つながる先（担当者など）が見つかりません')
    expect(
      describeImportError('23503', 'insert or update on table "crm_opportunities" violates foreign key constraint "crm_opportunities_stage_fkey"')
    ).toContain('商談のフェーズ')
    expect(describeImportError('23503', 'violates foreign key constraint "crm_leads_status_fkey"')).toContain('リードの状況')
    expect(describeImportError('23503', 'violates foreign key constraint "crm_activities_status_fkey"')).toContain('ToDo の状況')
  })

  it('知らないものは Postgres の原文のまま出す', () => {
    expect(describeImportError('XX000', 'something odd')).toBe('something odd')
    expect(describeImportError('', '')).toBe('不明なエラー')
  })
})

describe('describeImportFailure（呼び出し全体の失敗）', () => {
  it('権限・件数・ログイン', () => {
    expect(describeImportFailure({ code: '42501', message: 'not allowed' })).toBe('取り込みの権限がありません（編集のチェックが要ります）')
    expect(describeImportFailure({ code: '22023', message: 'too many rows: 2001 (max 2000)' })).toBe(
      `1 回に取り込めるのは ${IMPORT_MAX_ROWS.toLocaleString('ja-JP')} 行までです`
    )
  })
  it('それ以外は message か既定の文', () => {
    expect(describeImportFailure({ message: 'network down' })).toBe('network down')
    expect(describeImportFailure(null)).toBe('取り込みに失敗しました')
  })
})

describe('parseImportResult', () => {
  it('RPC の返り値を取り出す', () => {
    expect(
      parseImportResult({
        inserted: 3,
        updated: 1,
        errors: [{ row: 2, code: '22P02', message: 'x' }],
        committed: false,
      })
    ).toEqual({ inserted: 3, updated: 1, errors: [{ row: 2, code: '22P02', message: 'x' }], committed: false })
  })
  it('欠けた値は 0・空・false にする', () => {
    expect(parseImportResult({})).toEqual({ inserted: 0, updated: 0, errors: [], committed: false })
    expect(parseImportResult(null)).toEqual({ inserted: 0, updated: 0, errors: [], committed: false })
  })
})

describe('IMPORT_MAX_ROWS', () => {
  it('DB の上限（2,000 行）と同じ', () => {
    expect(IMPORT_MAX_ROWS).toBe(2000)
  })
})
