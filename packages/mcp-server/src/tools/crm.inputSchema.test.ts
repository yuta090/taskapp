import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { allTools } from './index.js'
import { crmConvertLeadSchema, crmDeleteSchema, crmDescribeSchema, crmQuerySchema, crmUpsertSchema } from './crm.js'

/**
 * 入力の形を固定する。CRM の読む道具は「決まった形の条件」だけを受け、レコードや ID の配列は受けない。
 * 書く道具（crm_upsert・crm_convert_lead・crm_delete）も 1 件ずつで、配列・まとめ書き（bulk）の入口は作らない。
 */

const FORBIDDEN_KEYS = ['records', 'rows', 'row', 'ids', 'data', 'items', 'values', 'payload', 'soql', 'query', 'sql']

function unwrap(s: z.ZodTypeAny): z.ZodTypeAny {
  if (s instanceof z.ZodOptional || s instanceof z.ZodNullable || s instanceof z.ZodDefault) {
    return unwrap((s as unknown as { _def: { innerType: z.ZodTypeAny } })._def.innerType)
  }
  return s
}

describe('crm 道具の入力の形', () => {
  it('crm_describe は配列を受けない', () => {
    for (const s of Object.values(crmDescribeSchema.shape)) {
      expect(unwrap(s as z.ZodTypeAny)).not.toBeInstanceOf(z.ZodArray)
    }
    expect(Object.keys(crmDescribeSchema.shape).sort()).toEqual(['object', 'spaceId'])
  })

  it('crm_query の配列は fields（文字）と conditions（field/operator/value）だけ', () => {
    const arrays = Object.entries(crmQuerySchema.shape).filter(([, s]) => unwrap(s as z.ZodTypeAny) instanceof z.ZodArray)
    expect(arrays.map(([k]) => k).sort()).toEqual(['conditions', 'fields'])

    const fields = unwrap(crmQuerySchema.shape.fields) as z.ZodArray<z.ZodTypeAny>
    expect(fields.element).toBeInstanceOf(z.ZodString)

    const conditions = unwrap(crmQuerySchema.shape.conditions) as z.ZodArray<z.ZodObject<z.ZodRawShape>>
    expect(Object.keys(conditions.element.shape).sort()).toEqual(['field', 'operator', 'value'])
  })

  it('crm_query の入力の名前は決まった 7 つだけ', () => {
    expect(Object.keys(crmQuerySchema.shape).sort()).toEqual(['conditions', 'cursor', 'fields', 'limit', 'object', 'order', 'spaceId'])
  })

  it('crm_query の説明に、カスタム項目は fields に名前を書いたときだけ返すことを書く', () => {
    const tool = allTools.find((t) => t.name === 'crm_query')
    expect(tool?.description).toContain('カスタム項目は fields に名前を書いたときだけ返す')
    expect(crmQuerySchema.shape.fields.description).toContain('カスタム項目は fields に名前を書いたときだけ返す')
  })

  it('spaceId は必須（省略できない）', () => {
    expect(crmDescribeSchema.safeParse({}).success).toBe(false)
    expect(crmQuerySchema.safeParse({ object: 'Account' }).success).toBe(false)
    expect(crmQuerySchema.safeParse({ spaceId: 's', object: 'Account' }).success).toBe(true)
  })

  it('知らない名前（records など）を付けた入力は、解釈されずに落ちる', () => {
    const parsed = crmQuerySchema.parse({ spaceId: 's', object: 'Account', records: [{ Id: 'x' }], ids: ['x'] })
    expect(parsed).not.toHaveProperty('records')
    expect(parsed).not.toHaveProperty('ids')
  })

  it('crm で始まる道具の入力に、レコード・ID・SQL を表す名前が無い', () => {
    const crm = allTools.filter((t) => t.name.startsWith('crm_'))
    expect(crm.map((t) => t.name).sort()).toEqual([
      'crm_convert_lead',
      'crm_delete',
      'crm_describe',
      'crm_list_spaces',
      'crm_query',
      'crm_upsert',
    ])
    for (const tool of crm) {
      for (const key of Object.keys(tool.inputSchema.shape)) {
        expect(FORBIDDEN_KEYS).not.toContain(key.toLowerCase())
      }
    }
  })

  it('crm の道具の説明に、読む・書くのどちらかが入っている（書く道具は「書く」と明記）', () => {
    const writers = ['crm_upsert', 'crm_convert_lead', 'crm_delete']
    for (const tool of allTools.filter((t) => t.name.startsWith('crm_'))) {
      expect(tool.description).toContain(writers.includes(tool.name) ? '書く' : '読む')
    }
  })

  it('書く道具の入力に、配列は 1 つも無い（入れ子の中も）', () => {
    const hasArray = (s: z.ZodTypeAny): boolean => {
      const u = unwrap(s)
      if (u instanceof z.ZodArray) return true
      if (u instanceof z.ZodObject) return Object.values(u.shape).some((v) => hasArray(v as z.ZodTypeAny))
      if (u instanceof z.ZodRecord) return hasArray(u.valueSchema)
      if (u instanceof z.ZodUnion) return (u.options as z.ZodTypeAny[]).some(hasArray)
      return false
    }
    for (const schema of [crmUpsertSchema, crmConvertLeadSchema, crmDeleteSchema]) {
      expect(hasArray(schema)).toBe(false)
    }
  })

  it('bulk・まとめ書きを表す名前を、どの crm 道具も持たない', () => {
    for (const tool of allTools.filter((t) => t.name.startsWith('crm_'))) {
      expect(tool.name).not.toMatch(/bulk|batch|many/i)
      for (const key of Object.keys(tool.inputSchema.shape)) expect(key.toLowerCase()).not.toMatch(/bulk|batch|many/)
    }
  })

  it('crm_upsert の record は、文字・数・真偽・null だけを値に持つ 1 件の辞書', () => {
    const record = unwrap(crmUpsertSchema.shape.record)
    expect(record).toBeInstanceOf(z.ZodRecord)
    expect(Object.keys(crmUpsertSchema.shape).sort()).toEqual(['object', 'record', 'spaceId'])
    expect(crmUpsertSchema.safeParse({ spaceId: 's', object: 'Account', record: { Name: 'a', Tags: ['x'] } }).success).toBe(false)
    expect(crmUpsertSchema.safeParse({ spaceId: 's', object: 'Account', record: { Name: 'a', Employees: 3, Flag: true, X: null } }).success).toBe(true)
    expect(crmUpsertSchema.safeParse({ spaceId: 's', object: 'Account', record: [{ Name: 'a' }] }).success).toBe(false)
  })

  it('crm_delete の id は 1 件の uuid で、既定は下見（dryRun）', () => {
    expect(unwrap(crmDeleteSchema.shape.id)).toBeInstanceOf(z.ZodString)
    expect(crmDeleteSchema.safeParse({ spaceId: 's', object: 'Account', id: ['a'] }).success).toBe(false)
    expect(crmDeleteSchema.safeParse({ spaceId: 's', object: 'Account', id: 'not-uuid' }).success).toBe(false)
    const ok = crmDeleteSchema.parse({ spaceId: 's', object: 'Account', id: '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b24' })
    expect(ok.dryRun).toBe(true)
  })

  it('crm_convert_lead の leadId は 1 件の uuid', () => {
    expect(crmConvertLeadSchema.safeParse({ spaceId: 's', leadId: ['x'] }).success).toBe(false)
    expect(crmConvertLeadSchema.safeParse({ spaceId: 's', leadId: '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b24' }).success).toBe(true)
  })
})
