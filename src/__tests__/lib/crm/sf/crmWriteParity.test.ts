import { describe, expect, it } from 'vitest'
import { CRM_OBJECTS, CRM_OBJECT_NAMES } from '../../../../../packages/mcp-server/src/lib/crmSf'
import { planCrmWrite } from '../../../../../packages/mcp-server/src/lib/crmWrite'
import { SF_OBJECT_NAMES } from '@/lib/crm/sf/schema'
import { convertRow, fieldTarget } from '@/lib/crm/sf/fromSf'

/**
 * 書く側の変換も、Web（src/lib/crm/sf/fromSf.ts の CSV 取り込み）と MCP（packages/mcp-server/src/lib/crmWrite.ts）の
 * **2か所にある**。片方だけ直すと、画面の取り込みと CLI・外のチャットで、同じ項目が別の列・別の値になる。
 * ここで、書ける項目が同じ列へ同じ値で入ることと、Id の扱いが同じことを突き合わせる。
 */

const SAMPLES: Record<string, { cell: string; value: string | number | boolean }> = {
  text: { cell: 'サンプル', value: 'サンプル' },
  number: { cell: '1234.5', value: 1234.5 },
  date: { cell: '2026-10-05', value: '2026-10-05' },
  datetime: { cell: '2026-10-05T18:30:00+09:00', value: '2026-10-05T18:30:00+09:00' },
  boolean: { cell: 'true', value: true },
}

describe('crmWrite（MCP）が Web の fromSf.ts と同じ列へ同じ値を入れる', () => {
  it('種類の名前が同じ', () => {
    expect([...CRM_OBJECT_NAMES]).toEqual([...SF_OBJECT_NAMES])
  })

  for (const name of CRM_OBJECT_NAMES) {
    const plain = CRM_OBJECTS[name].fields.filter(
      (f) => !f.readOnly && f.type !== 'ref' && f.sf !== 'Id' && f.columns.length === 1 && SAMPLES[f.type],
    )

    it.each(plain.map((f) => [f.sf, f] as const))(`${name}.%s`, (_sf, field) => {
      const sample = SAMPLES[field.type]
      const web = convertRow(name, [field.sf], [sample.cell], [fieldTarget(field.sf)])
      const mcp = planCrmWrite(name, { [field.sf]: sample.value })
      expect(mcp.columns[field.columns[0]]).toEqual(web[field.columns[0]])
    })
  }

  it('Id: uuid は id、SF の Id（uuid でない）は sf_id として扱う', () => {
    const uuid = '0b7a2c1e-5d34-4a52-9f0e-3c6a1d8e4b24'
    const sfId = '0015g00000AbCdEAAA'
    const webUuid = convertRow('Account', ['Id'], [uuid], [fieldTarget('Id')])
    const webSf = convertRow('Account', ['Id'], [sfId], [fieldTarget('Id')])
    expect(planCrmWrite('Account', { Id: uuid }).id).toBe(webUuid.id)
    expect(planCrmWrite('Account', { Id: sfId }).sfIdKey).toBe(webSf.sf_id)
  })
})
