import { QUEUED_ABANDON_MS } from '@/lib/crm/sf-sync/runs'
import { describe, expect, it } from 'vitest'
import {
  defaultSettings,
  parseDryCounts,
  stopReasonText,
  parseMissingFields,
  isRunStale,
  isFieldSelected,
  RUN_STALE_MS,
  toggleField,
  toggleObject,
  type SyncSettingsView,
} from '@/lib/crm/sf-sync/view'
import type { CatalogField } from '@/lib/crm/sf-sync/fields'

const f = (name: string, over: Partial<CatalogField> = {}): CatalogField => ({
  name,
  label: name,
  type: 'string',
  selectable: true,
  required: false,
  mapping: 'standard',
  defaultSelected: true,
  ...over,
})

const catalog = {
  Account: [f('Name', { required: true }), f('Phone'), f('Weird__c', { selectable: false, mapping: null, defaultSelected: false })],
  Contact: [f('LastName', { required: true }), f('Email')],
}

describe('defaultSettings', () => {
  it('取り込みだけ・取引先と責任者・既定で選ぶ項目（選べない項目は外す）', () => {
    expect(defaultSettings(catalog)).toEqual({
      direction: 'import',
      objects: ['Account', 'Contact'],
      fieldMap: { Account: ['Name', 'Phone'], Contact: ['LastName', 'Email'] },
      conflictWinner: 'salesforce',
    })
  })

  it('項目の一覧がまだ無ければ、必須の項目だけ', () => {
    expect(defaultSettings(null).fieldMap).toEqual({ Account: ['Name'], Contact: ['LastName'] })
  })
})

describe('toggleObject', () => {
  const base: SyncSettingsView = defaultSettings(catalog)

  it('外すと対象と項目の対応から消える', () => {
    const next = toggleObject(base, 'Contact', catalog)
    expect(next.objects).toEqual(['Account'])
    expect(next.fieldMap.Contact).toBeUndefined()
  })

  it('最後の 1 つは外せない（変えない）', () => {
    const one = toggleObject(base, 'Contact', catalog)
    expect(toggleObject(one, 'Account', catalog)).toBe(one)
  })

  it('足すと、既定の項目つきで戻る。並びは取引先→責任者', () => {
    const one = toggleObject(base, 'Account', catalog)
    const back = toggleObject(one, 'Account', catalog)
    expect(back.objects).toEqual(['Account', 'Contact'])
    expect(back.fieldMap.Account).toEqual(['Name', 'Phone'])
  })
})

describe('toggleField', () => {
  const base = defaultSettings(catalog)

  it('選んでいる項目を外す・外した項目を足す', () => {
    const off = toggleField(base, 'Account', 'Phone', catalog)
    expect(off.fieldMap.Account).toEqual(['Name'])
    expect(toggleField(off, 'Account', 'Phone', catalog).fieldMap.Account).toEqual(['Name', 'Phone'])
  })

  it('必須の項目と、選べない項目は変えない', () => {
    expect(toggleField(base, 'Account', 'Name', catalog)).toBe(base)
    expect(toggleField(base, 'Account', 'Weird__c', catalog)).toBe(base)
    expect(toggleField(base, 'Account', 'Unknown', catalog)).toBe(base)
  })

  it('選んでいない対象の項目は変えない', () => {
    const one = toggleObject(base, 'Contact', catalog)
    expect(toggleField(one, 'Contact', 'Email', catalog)).toBe(one)
  })
})

describe('項目名の大文字小文字（予行と同じ正規化）', () => {
  const saved: SyncSettingsView = { ...defaultSettings(catalog), fieldMap: { Account: ['name', 'phone'], Contact: ['LastName'] } }

  it('保存が小文字でも、選んでいると判定する', () => {
    expect(isFieldSelected(saved, 'Account', 'Phone')).toBe(true)
    expect(isFieldSelected(saved, 'Account', 'Weird__c')).toBe(false)
  })

  it('別の項目を足しても、表記の違う保存済みの選択は消えず、正規の名前になる', () => {
    const cat = { ...catalog, Account: [...catalog.Account, f('Industry')] }
    const next = toggleField(saved, 'Account', 'Industry', cat)
    expect(next.fieldMap.Account).toEqual(['Name', 'Phone', 'Industry'])
  })

  it('保存が小文字の項目も、外せる（別の綴りが残らない）', () => {
    const next = toggleField(saved, 'Account', 'Phone', catalog)
    expect(next.fieldMap.Account).toEqual(['name'])
    expect(isFieldSelected(next, 'Account', 'Phone')).toBe(false)
  })
})

describe('parseDryCounts', () => {
  const obj = { sfTotal: 10, checked: 10, truncated: false, create: 3, rewrite: 4, csvRewrite: 1, same: 2, deleted: 0, unmappable: 1, ownerUnmapped: 0, unresolvedRefs: 0 }
  const counts = {
    mode: 'dry',
    ...obj,
    byObject: { Account: obj },
    samples: [{ object: 'Account', sfId: '001000000000001AAA', kind: 'unmappable', reason: 'required_empty' }],
    users: { matched: 2, unmatchedSf: 1, unmatchedMembers: 0, ambiguous: 0 },
  }

  it('件数・オブジェクト別・担当者の対応・見本を取り出す', () => {
    const r = parseDryCounts(counts)
    expect(r?.total).toEqual(obj)
    expect(r?.byObject.Account).toEqual(obj)
    expect(r?.users).toEqual({ matched: 2, unmatchedSf: 1, unmatchedMembers: 0, ambiguous: 0 })
    expect(r?.samples).toHaveLength(1)
  })

  it('見本の ID は 18 桁の英数字だけ通す。それ以外（古い記録に残った元の文字列）は null にして出さない', () => {
    const r = parseDryCounts({
      ...counts,
      samples: [
        { object: 'Account', sfId: 'secret-not-an-id', kind: 'unmappable', reason: 'invalid_id' },
        { object: 'Account', sfId: null, kind: 'unmappable', reason: 'invalid_id' },
        { object: 'Account', sfId: '001000000000001AAA', kind: 'create' },
      ],
    })
    expect(r?.samples.map((s) => s.sfId)).toEqual([null, null, '001000000000001AAA'])
    expect(JSON.stringify(r)).not.toContain('secret-not-an-id')
  })

  it('形が違う・空なら null（壊れた値を画面に出さない）', () => {
    expect(parseDryCounts(null)).toBeNull()
    expect(parseDryCounts({})).toBeNull()
    expect(parseDryCounts({ ...counts, create: 'x' })).toBeNull()
  })

  it('メールアドレスのような余計な値は拾わない', () => {
    const r = parseDryCounts({ ...counts, users: { ...counts.users, email: 'a@example.com' }, extra: 'a@example.com' })
    expect(JSON.stringify(r)).not.toContain('a@example.com')
  })

  it('users や見本が無くても読める', () => {
    const { users: _u, samples: _s, ...rest } = counts
    void _u
    void _s
    const r = parseDryCounts(rest)
    expect(r?.users).toBeNull()
    expect(r?.samples).toEqual([])
  })
})

describe('stopReasonText', () => {
  it('分かっている理由は文言にし、知らない理由は一般の文言', () => {
    expect(stopReasonText('needs_reauth')).toContain('つなぎ直')
    expect(stopReasonText('sf_rate_limited')).toContain('Salesforce')
    expect(stopReasonText('too_many_local_rows')).toContain('10 万')
    expect(stopReasonText('connection_changed')).toContain('接続が変わった')
    expect(stopReasonText('something_new')).toContain('止まりました')
    expect(stopReasonText(null)).toContain('止まりました')
  })
})

describe('isRunStale（心拍が止まったままの実行は、画面からやり直せる）', () => {
  const NOW = Date.parse('2026-12-10T12:00:00+09:00')
  const beat = (msAgo: number) => new Date(NOW - msAgo).toISOString()

  it('queued・running で、心拍が 10 分より前なら止まったもの', () => {
    expect(isRunStale({ state: 'running', heartbeat_at: beat(RUN_STALE_MS + 1000) }, NOW)).toBe(true)
  })

  it('queued は cron が引き取るまで待つので、30 分を過ぎるまで止まったものにしない', () => {
    expect(isRunStale({ state: 'queued', heartbeat_at: beat(RUN_STALE_MS + 1000) }, NOW)).toBe(false)
    expect(isRunStale({ state: 'queued', heartbeat_at: beat(QUEUED_ABANDON_MS + 1000) }, NOW)).toBe(true)
  })

  it('心拍が 10 分以内なら動いているもの', () => {
    expect(isRunStale({ state: 'running', heartbeat_at: beat(60_000) }, NOW)).toBe(false)
  })

  it('終わった実行・心拍の時刻が無い（押した直後の仮の行）・読めない値は、止まったものにしない', () => {
    expect(isRunStale({ state: 'done', heartbeat_at: beat(RUN_STALE_MS * 10) }, NOW)).toBe(false)
    expect(isRunStale({ state: 'queued', heartbeat_at: null }, NOW)).toBe(false)
    expect(isRunStale({ state: 'running', heartbeat_at: 'x' }, NOW)).toBe(false)
  })
})

describe('field_missing', () => {
  it('止まった理由の文言と、項目名の取り出し（API 名の形だけ）', () => {
    expect(stopReasonText('field_missing')).toContain('項目')
    expect(parseMissingFields({ missingFields: { Account: ['Gone__c', 'bad name', 5], Contact: ['LastName'], Other: ['X'] } })).toEqual(['Gone__c', 'LastName'])
    expect(parseMissingFields({})).toEqual([])
    expect(parseMissingFields(null)).toEqual([])
  })
})
