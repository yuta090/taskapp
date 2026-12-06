import { describe, expect, it } from 'vitest'
import { CRM_OBJECTS, CRM_OBJECT_NAMES, toSfRecord as mcpToSfRecord } from '../../../../../packages/mcp-server/src/lib/crmSf'
import { SF_OBJECT_NAMES, SF_SCHEMAS } from '@/lib/crm/sf/schema'
import { sfColumnSpecs, toSfRecord } from '@/lib/crm/sf/toSf'

/**
 * CRM の項目の表と SF 形式への変換は、Web（src/lib/crm/sf）と MCP（packages/mcp-server/src/lib/crmSf.ts）の
 * **2か所にある**（パッケージをまたぐので実装は共有できない）。片方だけ直すと、画面と CLI で項目名や値の形が食い違う。
 * ここで項目の表と変換結果を突き合わせる（specLinkParity.test.ts と同じ考え方）。
 */

describe('crmSf（MCP の写し）が Web の schema.ts / toSf.ts と同じ', () => {
  it('種類の名前と並び', () => {
    expect([...CRM_OBJECT_NAMES]).toEqual([...SF_OBJECT_NAMES])
  })

  it.each([...SF_OBJECT_NAMES])('%s: 表名・ラベル・項目の表が同じ', (name) => {
    expect(CRM_OBJECTS[name].table).toBe(SF_SCHEMAS[name].table)
    expect(CRM_OBJECTS[name].label).toBe(SF_SCHEMAS[name].label)
    expect(CRM_OBJECTS[name].fields.map((f) => ({ ...f }))).toEqual(sfColumnSpecs(name).map((f) => ({ ...f })))
  })

  it.each([...SF_OBJECT_NAMES])('%s: 全部の列が入った行・空の行・値が null の行で、変換結果が同じ', (name) => {
    const columns = new Set(sfColumnSpecs(name).flatMap((s) => [...s.columns]))
    const types = new Map(sfColumnSpecs(name).flatMap((s) => s.columns.map((c) => [c, s.type] as const)))
    const sample = (type: string | undefined, col: string): unknown => {
      switch (type) {
        case 'number':
          return '1234.5'
        case 'date':
          return '2026-10-05T00:00:00+09:00'
        case 'datetime':
          return '2026-10-05T18:30:00+09:00'
        case 'boolean':
          return true
        default:
          return `v-${col}`
      }
    }
    const full: Record<string, unknown> = {
      sf_id: '0015g00000AbCdE',
      custom_fields: { Region__c: '関東', Name: 'x' },
      space_id: 's',
    }
    const nulls: Record<string, unknown> = {}
    for (const c of columns) {
      full[c] = sample(types.get(c), c)
      nulls[c] = null
    }
    for (const row of [full, nulls, {}, { id: 'x' }]) {
      expect(mcpToSfRecord(name, row)).toEqual(toSfRecord(name, row))
    }
  })

  it('WhatId / WhoId は入っているほうを採る（Web と同じ）', () => {
    const rows = [
      { what_account_id: 'a', what_opportunity_id: 'o', who_contact_id: 'c', who_lead_id: 'l' },
      { what_account_id: 'a', what_opportunity_id: null, who_contact_id: null, who_lead_id: 'l' },
    ]
    for (const row of rows) expect(mcpToSfRecord('Task', row)).toEqual(toSfRecord('Task', row))
  })
})
