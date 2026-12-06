import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import { allTools } from './index.js'
import { crmDescribeSchema, crmQuerySchema } from './crm.js'

/**
 * 入力の形を固定する。CRM の読む道具は「決まった形の条件」だけを受け、レコードや ID の配列は受けない。
 * （PR11 で書く道具を足すときに、うっかり records を受ける形にしないための番人）
 */

const FORBIDDEN_KEYS = ['records', 'record', 'rows', 'row', 'ids', 'data', 'items', 'values', 'payload', 'soql', 'query', 'sql']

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
    expect(crm.map((t) => t.name).sort()).toEqual(['crm_describe', 'crm_list_spaces', 'crm_query'])
    for (const tool of crm) {
      for (const key of Object.keys(tool.inputSchema.shape)) {
        expect(FORBIDDEN_KEYS).not.toContain(key.toLowerCase())
      }
    }
  })

  it('crm の道具は、書き込みの操作を求めない（read だけ）', () => {
    for (const tool of allTools.filter((t) => t.name.startsWith('crm_'))) {
      expect(tool.description).toContain('読む')
    }
  })
})
