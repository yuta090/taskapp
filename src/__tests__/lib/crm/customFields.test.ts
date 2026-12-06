import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { SF_SCHEMAS } from '@/lib/crm/sf/schema'
import {
  CUSTOM_FIELD_DATA_TYPES,
  CUSTOM_FIELD_RESERVED_API_NAMES,
  CUSTOM_FIELD_TYPE_LABELS,
  applyCustomFieldChange,
  apiNameFromInput,
  customFieldErrorMessage,
  customFieldInputText,
  formatCustomFieldValue,
  parseCustomFieldInput,
  parsePicklistText,
  pickCustomFieldValue,
  picklistText,
  sortCustomFieldDefs,
  splitCustomFieldValues,
  validateApiName,
  validateCustomFieldValue,
  validateLabel,
  validatePicklistValues,
  type CustomFieldDefShape,
} from '@/lib/crm/customFields'

/**
 * カスタム項目（SF の「カスタム項目」）の規則。DB（crm_custom_field_defs・crm_merge_custom_fields）と同じ規則を、
 * 画面の入力検査・表示に使う。DB の側は supabase/tests/crm_custom_fields_assert.sql が確かめる。
 */

const def = (over: Partial<CustomFieldDefShape> = {}): CustomFieldDefShape => ({
  api_name: 'Rank__c',
  label: 'ランク',
  data_type: 'text',
  picklist_values: [],
  sort_order: 1,
  ...over,
})

describe('予約名', () => {
  it('schema.ts の __c の項目は、すべて予約名に入っている（DB の予約名と同じ並びで持つ）', () => {
    const reserved = new Set(CUSTOM_FIELD_RESERVED_API_NAMES.map((n) => n.toLowerCase()))
    const used = new Set<string>()
    for (const schema of Object.values(SF_SCHEMAS)) {
      for (const f of schema.fields) if (f.sf.endsWith('__c')) used.add(f.sf)
    }
    expect(used.size).toBeGreaterThan(0)
    for (const name of used) expect(reserved.has(name.toLowerCase()), `${name} が予約名に無い`).toBe(true)
  })

  it('MCP の crmSf.ts にある __c の項目も、すべて予約名に入っている', () => {
    const text = fs.readFileSync(path.resolve(process.cwd(), 'packages/mcp-server/src/lib/crmSf.ts'), 'utf8')
    const names = new Set([...text.matchAll(/sf:\s*'([A-Za-z0-9_]+__c)'/g)].map((m) => m[1]))
    expect(names.size).toBeGreaterThan(0)
    const reserved = new Set(CUSTOM_FIELD_RESERVED_API_NAMES.map((n) => n.toLowerCase()))
    for (const name of names) expect(reserved.has(name.toLowerCase()), `${name} が予約名に無い`).toBe(true)
  })

  it('DB の予約名（migration の check 制約）と一致する', () => {
    const dir = path.resolve(process.cwd(), 'supabase/migrations')
    const file = fs.readdirSync(dir).find((f) => !f.startsWith('.') && f.endsWith('_crm_custom_fields.sql'))
    expect(file).toBeTruthy()
    const sql = fs.readFileSync(path.join(dir, file as string), 'utf8').replace(/--[^\n]*/g, '')
    const block = /crm_cfd_api_name_reserved\s+check\s*\(lower\(api_name\)\s*<>\s*all\s*\(array\[([^\]]+)\]/i.exec(sql)
    expect(block).not.toBeNull()
    const inSql = [...(block as RegExpExecArray)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]).sort()
    expect(inSql).toEqual(CUSTOM_FIELD_RESERVED_API_NAMES.map((n) => n.toLowerCase()).sort())
  })

  it('予約名は作れない（大文字小文字を区別しない）', () => {
    expect(validateApiName('NameKana__c')).not.toBeNull()
    expect(validateApiName('namekana__c')).not.toBeNull()
    expect(validateApiName('SfId__c')).not.toBeNull()
    expect(validateApiName('TaskApp_Id__c')).not.toBeNull()
  })
})

describe('API 名', () => {
  it('入力に __c が無ければ付ける。ある（大文字小文字違いも）ならそのまま', () => {
    expect(apiNameFromInput('Rank')).toBe('Rank__c')
    expect(apiNameFromInput('  Rank ')).toBe('Rank__c')
    expect(apiNameFromInput('Rank__c')).toBe('Rank__c')
    expect(apiNameFromInput('')).toBe('')
    expect(apiNameFromInput('   ')).toBe('')
  })

  it('英字で始まり、英数字と単独の _ だけ・最後が __c・40 文字まで', () => {
    expect(validateApiName('Rank__c')).toBeNull()
    expect(validateApiName('A__c')).toBeNull()
    expect(validateApiName('A_b_C1__c')).toBeNull()
    expect(validateApiName('a'.repeat(37) + '__c')).toBeNull()
    expect(validateApiName('a'.repeat(38) + '__c')).not.toBeNull()
    expect(validateApiName('__c')).not.toBeNull()
    expect(validateApiName('1Rank__c')).not.toBeNull()
    expect(validateApiName('_Rank__c')).not.toBeNull()
    expect(validateApiName('Ra__nk__c')).not.toBeNull()
    expect(validateApiName('Rank___c')).not.toBeNull()
    expect(validateApiName('Rank__C')).not.toBeNull()
    expect(validateApiName('Ra nk__c')).not.toBeNull()
    expect(validateApiName('ランク__c')).not.toBeNull()
    expect(validateApiName('')).not.toBeNull()
  })
})

describe('表示名・選択肢', () => {
  it('表示名は前後の空白（全角を含む）を除いて 1〜80 文字', () => {
    expect(validateLabel('ランク')).toBeNull()
    expect(validateLabel('  　 ')).not.toBeNull()
    expect(validateLabel('')).not.toBeNull()
    expect(validateLabel('あ'.repeat(80))).toBeNull()
    expect(validateLabel('あ'.repeat(81))).not.toBeNull()
  })

  it('選択肢の入力は 1 行 1 つ。前後の空白と空行を除く', () => {
    expect(parsePicklistText(' 見込み \n\n商談中\r\n  \n受注')).toEqual(['見込み', '商談中', '受注'])
    expect(parsePicklistText('')).toEqual([])
    expect(picklistText(['a', 'b'])).toBe('a\nb')
  })

  it('選択リストは 1〜200 個・重複なし・各 255 文字まで。ほかの型では検査しない', () => {
    expect(validatePicklistValues('picklist', ['a', 'b'])).toBeNull()
    expect(validatePicklistValues('picklist', [])).not.toBeNull()
    expect(validatePicklistValues('picklist', ['a', 'a'])).not.toBeNull()
    expect(validatePicklistValues('picklist', ['a'.repeat(256)])).not.toBeNull()
    expect(validatePicklistValues('picklist', ['a'.repeat(255)])).toBeNull()
    expect(validatePicklistValues('picklist', Array.from({ length: 200 }, (_, i) => `v${i}`))).toBeNull()
    expect(validatePicklistValues('picklist', Array.from({ length: 201 }, (_, i) => `v${i}`))).not.toBeNull()
    expect(validatePicklistValues('text', [])).toBeNull()
  })

  it('型の表示名がすべての型にある', () => {
    for (const t of CUSTOM_FIELD_DATA_TYPES) expect(CUSTOM_FIELD_TYPE_LABELS[t]).toBeTruthy()
    expect(CUSTOM_FIELD_DATA_TYPES).toHaveLength(12)
  })
})

describe('値の検査（DB の crm_merge_custom_fields と同じ規則）', () => {
  const ok = (d: Partial<CustomFieldDefShape>, v: unknown) => expect(validateCustomFieldValue(def(d), v)).toBeNull()
  const ng = (d: Partial<CustomFieldDefShape>, v: unknown) => expect(validateCustomFieldValue(def(d), v)).not.toBeNull()

  it('text / email / phone は文字 255 まで', () => {
    ok({ data_type: 'text' }, 'abc')
    ok({ data_type: 'text' }, '')
    ng({ data_type: 'text' }, 12)
    ng({ data_type: 'text' }, true)
    ng({ data_type: 'text' }, { a: 1 })
    ok({ data_type: 'text' }, 'あ'.repeat(255))
    ng({ data_type: 'text' }, 'あ'.repeat(256))
    ok({ data_type: 'email' }, 'a@example.com')
    ng({ data_type: 'phone' }, 123)
    ng({ data_type: 'phone' }, '1'.repeat(256))
  })

  it('textarea は 32768 まで・url は 2048 まで', () => {
    ok({ data_type: 'textarea' }, 'a'.repeat(32768))
    ng({ data_type: 'textarea' }, 'a'.repeat(32769))
    ok({ data_type: 'url' }, 'https://example.com/' + 'a'.repeat(100))
    ng({ data_type: 'url' }, 'a'.repeat(2049))
  })

  it('number / currency / percent は数', () => {
    for (const t of ['number', 'currency', 'percent'] as const) {
      ok({ data_type: t }, 12)
      ok({ data_type: t }, -12.5)
      ng({ data_type: t }, '12')
      ng({ data_type: t }, true)
      ng({ data_type: t }, Number.NaN)
    }
  })

  it('checkbox は true / false', () => {
    ok({ data_type: 'checkbox' }, true)
    ok({ data_type: 'checkbox' }, false)
    ng({ data_type: 'checkbox' }, 'true')
    ng({ data_type: 'checkbox' }, 1)
  })

  it('date は実在する YYYY-MM-DD', () => {
    ok({ data_type: 'date' }, '2026-10-05')
    ok({ data_type: 'date' }, '2028-02-29')
    ng({ data_type: 'date' }, '2026-02-29')
    ng({ data_type: 'date' }, '2026-02-30')
    ng({ data_type: 'date' }, '2026-13-01')
    ng({ data_type: 'date' }, '2026/10/05')
    ng({ data_type: 'date' }, '2026-10-05T09:00:00Z')
    ng({ data_type: 'date' }, 20261005)
  })

  it('datetime は日時として読める文字（日付だけも可）', () => {
    ok({ data_type: 'datetime' }, '2026-10-05T09:00:00+09:00')
    ok({ data_type: 'datetime' }, '2026-10-05T00:00:00.000Z')
    ok({ data_type: 'datetime' }, '2026-10-05')
    ng({ data_type: 'datetime' }, 'あした')
    ng({ data_type: 'datetime' }, 'now')
    ng({ data_type: 'datetime' }, '2026-10-05T25:00:00Z')
    ng({ data_type: 'datetime' }, 1790000000)
  })

  it('picklist は選択肢のどれか（大文字小文字も区別）', () => {
    const d = { data_type: 'picklist' as const, picklist_values: ['A', 'B 社'] }
    ok(d, 'B 社')
    ng(d, 'C')
    ng(d, 'a')
    ng(d, '')
    ng(d, 1)
  })

  it('理由の文面は DB と同じ（API 名は含めない）', () => {
    expect(validateCustomFieldValue(def({ data_type: 'number' }), 'x')).toBe('数で渡してください')
    expect(validateCustomFieldValue(def({ data_type: 'picklist', picklist_values: ['A', 'B 社'] }), 'Z')).toBe(
      '選択肢（A / B 社）のどれかにしてください'
    )
  })
})

describe('入力欄の文字 → 保存する値', () => {
  const parse = (d: Partial<CustomFieldDefShape>, raw: string | boolean) => parseCustomFieldInput(def(d), raw)

  it('空は null（消す）', () => {
    for (const t of ['text', 'textarea', 'number', 'currency', 'percent', 'date', 'datetime', 'picklist', 'email', 'phone', 'url'] as const) {
      expect(parse({ data_type: t, picklist_values: ['a'] }, '')).toEqual({ ok: true, value: null })
      expect(parse({ data_type: t, picklist_values: ['a'] }, '   ')).toEqual({ ok: true, value: null })
    }
  })

  it('文字の型は前後の空白を除いた文字', () => {
    expect(parse({ data_type: 'text' }, ' abc ')).toEqual({ ok: true, value: 'abc' })
    expect(parse({ data_type: 'textarea' }, 'a\nb')).toEqual({ ok: true, value: 'a\nb' })
    expect(parse({ data_type: 'text' }, 'a'.repeat(256))).toMatchObject({ ok: false })
  })

  it('数の型は数。カンマ・全角の数字も読む。読めなければエラー', () => {
    expect(parse({ data_type: 'number' }, '12.5')).toEqual({ ok: true, value: 12.5 })
    expect(parse({ data_type: 'currency' }, '1,500,000')).toEqual({ ok: true, value: 1500000 })
    expect(parse({ data_type: 'percent' }, '３３')).toEqual({ ok: true, value: 33 })
    expect(parse({ data_type: 'number' }, '-3')).toEqual({ ok: true, value: -3 })
    expect(parse({ data_type: 'number' }, 'abc')).toMatchObject({ ok: false })
    expect(parse({ data_type: 'number' }, '1e3')).toMatchObject({ ok: false })
    expect(parse({ data_type: 'number' }, '1.2.3')).toMatchObject({ ok: false })
  })

  it('チェックは true / false（空にはならない）', () => {
    expect(parse({ data_type: 'checkbox' }, true)).toEqual({ ok: true, value: true })
    expect(parse({ data_type: 'checkbox' }, false)).toEqual({ ok: true, value: false })
  })

  it('日付はそのまま。日時は時差つきの文字にする', () => {
    expect(parse({ data_type: 'date' }, '2026-10-05')).toEqual({ ok: true, value: '2026-10-05' })
    expect(parse({ data_type: 'date' }, '2026-02-30')).toMatchObject({ ok: false })
    const r = parse({ data_type: 'datetime' }, '2026-10-05T09:30')
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(typeof r.value).toBe('string')
      expect(r.value).toMatch(/^2026-10-05T09:30:00\.000[+-]\d{2}:\d{2}$/)
      expect(validateCustomFieldValue(def({ data_type: 'datetime' }), r.value)).toBeNull()
    }
    expect(parse({ data_type: 'datetime' }, 'あした')).toMatchObject({ ok: false })
  })

  it('選択リストは選択肢のどれか', () => {
    expect(parse({ data_type: 'picklist', picklist_values: ['A', 'B'] }, 'B')).toEqual({ ok: true, value: 'B' })
    expect(parse({ data_type: 'picklist', picklist_values: ['A', 'B'] }, 'C')).toMatchObject({ ok: false })
  })
})

describe('値 → 入力欄・表示', () => {
  it('入力欄に入れる文字', () => {
    expect(customFieldInputText(def({ data_type: 'text' }), 'abc')).toBe('abc')
    expect(customFieldInputText(def({ data_type: 'number' }), 12.5)).toBe('12.5')
    expect(customFieldInputText(def({ data_type: 'date' }), '2026-10-05')).toBe('2026-10-05')
    expect(customFieldInputText(def({ data_type: 'text' }), null)).toBe('')
    expect(customFieldInputText(def({ data_type: 'text' }), undefined)).toBe('')
    expect(customFieldInputText(def({ data_type: 'number' }), 'x')).toBe('x')
  })

  it('日時の入力欄は、端末の時刻の YYYY-MM-DDTHH:mm', () => {
    const d = new Date(2026, 9, 5, 9, 30)
    const iso = `2026-10-05T09:30:00${offsetOf(d)}`
    expect(customFieldInputText(def({ data_type: 'datetime' }), iso)).toBe('2026-10-05T09:30')
    expect(customFieldInputText(def({ data_type: 'datetime' }), 'あした')).toBe('')
  })

  it('表示の文字', () => {
    expect(formatCustomFieldValue(def({ data_type: 'text' }), 'abc')).toBe('abc')
    expect(formatCustomFieldValue(def({ data_type: 'number' }), 1234.5)).toBe('1,234.5')
    expect(formatCustomFieldValue(def({ data_type: 'currency' }), 1500000)).toBe('¥1,500,000')
    expect(formatCustomFieldValue(def({ data_type: 'percent' }), 33.3)).toBe('33.3%')
    expect(formatCustomFieldValue(def({ data_type: 'checkbox' }), true)).toBe('はい')
    expect(formatCustomFieldValue(def({ data_type: 'checkbox' }), false)).toBe('いいえ')
    expect(formatCustomFieldValue(def({ data_type: 'date' }), '2026-10-05')).toBe('2026/10/05')
    expect(formatCustomFieldValue(def({ data_type: 'text' }), null)).toBe('')
    expect(formatCustomFieldValue(def({ data_type: 'number' }), 'x')).toBe('x')
  })

  it('日時の表示は端末の時刻', () => {
    const d = new Date(2026, 9, 5, 9, 30)
    const iso = `2026-10-05T09:30:00${offsetOf(d)}`
    expect(formatCustomFieldValue(def({ data_type: 'datetime' }), iso)).toBe('2026/10/05 09:30')
  })
})

describe('定義と値の突き合わせ', () => {
  const defs = [
    def({ api_name: 'B__c', label: 'B', sort_order: 2 }),
    def({ api_name: 'A__c', label: 'A', sort_order: 1 }),
    def({ api_name: 'C__c', label: 'C', sort_order: 1 }),
  ]

  it('並びは sort_order → API 名', () => {
    expect(sortCustomFieldDefs(defs).map((d) => d.api_name)).toEqual(['A__c', 'C__c', 'B__c'])
  })

  it('定義のある項目と、定義の無い __c の項目に分ける（大文字小文字は区別しない）', () => {
    const r = splitCustomFieldValues(defs, { a__C: 'x', Z__c: 1, plain: 'no', Old__c: { a: 1 } })
    expect(r.defined.map((x) => [x.def.api_name, x.value])).toEqual([
      ['A__c', 'x'],
      ['C__c', undefined],
      ['B__c', undefined],
    ])
    expect(r.orphans).toEqual([
      { key: 'Old__c', text: '{"a":1}' },
      { key: 'Z__c', text: '1' },
    ])
  })

  it('綴りだけ違うキーが複数あるときは、定義の名前のキーを読む（キーの並び順に左右されない）', () => {
    const one = [def({ api_name: 'Rank__c' })]
    expect(splitCustomFieldValues(one, { Rank__c: 'A', rank__C: 'old' }).defined[0].value).toBe('A')
    expect(splitCustomFieldValues(one, { rank__C: 'old', Rank__c: 'A' }).defined[0].value).toBe('A')
    expect(splitCustomFieldValues(one, { RANK__C: 'x', rank__C: 'old', Rank__c: 'A' }).defined[0].value).toBe('A')
  })

  it('定義の名前が無く、綴り違いが複数あるときは、キーの並びに左右されず同じ値を読む', () => {
    const one = [def({ api_name: 'Rank__c' })]
    const a = splitCustomFieldValues(one, { rank__c: 'low', RANK__C: 'up' }).defined[0].value
    const b = splitCustomFieldValues(one, { RANK__C: 'up', rank__c: 'low' }).defined[0].value
    expect(a).toBe(b)
    expect(a).toBe(pickCustomFieldValue({ rank__c: 'low', RANK__C: 'up' }, 'Rank__c'))
  })

  it('定義の名前のキーが無いときは、綴りの違うキーを読む', () => {
    const one = [def({ api_name: 'Rank__c' })]
    expect(splitCustomFieldValues(one, { rank__C: 'old' }).defined[0].value).toBe('old')
  })

  it('綴りの違うキーは「定義の無い項目」に出さない', () => {
    const one = [def({ api_name: 'Rank__c' })]
    expect(splitCustomFieldValues(one, { Rank__c: 'A', rank__C: 'old' }).orphans).toEqual([])
  })

  it('custom_fields が null・配列でも落ちない', () => {
    expect(splitCustomFieldValues(defs, null).orphans).toEqual([])
    expect(splitCustomFieldValues(defs, [1] as never).orphans).toEqual([])
  })

  it('1 つのキーだけ足す・消す（ほかの値はそのまま）', () => {
    expect(applyCustomFieldChange({ a__c: 1, b__c: 2 }, 'c__c', 3)).toEqual({ a__c: 1, b__c: 2, c__c: 3 })
    expect(applyCustomFieldChange({ a__c: 1, b__c: 2 }, 'a__c', null)).toEqual({ b__c: 2 })
    expect(applyCustomFieldChange(null, 'a__c', 'x')).toEqual({ a__c: 'x' })
    const before = { a__c: 1 }
    applyCustomFieldChange(before, 'a__c', 2)
    expect(before).toEqual({ a__c: 1 })
  })
})

describe('エラーの文言', () => {
  it('値の検査の 22023 は「API 名: 理由」にする', () => {
    expect(customFieldErrorMessage({ code: '22023', message: 'custom_field_invalid: Rank__c: 数で渡してください' }, 'x')).toBe(
      'Rank__c: 数で渡してください'
    )
  })
  it('定義の 22023 は理由だけ', () => {
    expect(customFieldErrorMessage({ code: '22023', message: 'custom_field_def: 表示名は 1〜80 文字にしてください' }, 'x')).toBe(
      '表示名は 1〜80 文字にしてください'
    )
  })
  it('重複・権限・それ以外', () => {
    expect(customFieldErrorMessage({ code: '23505', message: 'custom_field_def: Rank__c は既にあります' }, 'x')).toBe('Rank__c は既にあります')
    expect(customFieldErrorMessage({ code: '23505', message: 'duplicate key' }, 'x')).toBe('同じ API 名の項目が既にあります')
    expect(customFieldErrorMessage({ code: '42501', message: 'forbidden' }, 'x')).toBe('この操作の権限がありません')
    expect(customFieldErrorMessage(new Error('boom'), 'x')).toBe('x')
    expect(customFieldErrorMessage(null, 'x')).toBe('x')
  })
})

function offsetOf(d: Date): string {
  const min = -d.getTimezoneOffset()
  const sign = min >= 0 ? '+' : '-'
  const abs = Math.abs(min)
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`
}

describe('pickCustomFieldValue（表示と巻き戻しで共通の、値の選び方）', () => {
  it('定義の名前のキーを先に読む', () => {
    expect(pickCustomFieldValue({ rank__C: 'old', Rank__c: 'A' }, 'Rank__c')).toBe('A')
    expect(pickCustomFieldValue({ Rank__c: null, rank__C: 'old' }, 'Rank__c')).toBeNull()
  })
  it('無ければ、綴りの違うキーを読む。複数あるときはキーの並びに関係なく、並べ替えた先頭のキー', () => {
    expect(pickCustomFieldValue({ rank__C: 'x' }, 'Rank__c')).toBe('x')
    expect(pickCustomFieldValue({ rank__c: 'low', RANK__C: 'up' }, 'Rank__c')).toBe('up')
    expect(pickCustomFieldValue({ RANK__C: 'up', rank__c: 'low' }, 'Rank__c')).toBe('up')
  })
  it('どれも無い・オブジェクトでないときは undefined', () => {
    expect(pickCustomFieldValue({ Other__c: 1 }, 'Rank__c')).toBeUndefined()
    expect(pickCustomFieldValue(null, 'Rank__c')).toBeUndefined()
    expect(pickCustomFieldValue([1], 'Rank__c')).toBeUndefined()
  })
})
