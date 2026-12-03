import { describe, it, expect } from 'vitest'
import { getSettingsCategories } from '@/app/(internal)/[orgId]/project/[spaceId]/settings/settingsNav'
import type { SettingSectionId } from '@/app/(internal)/[orgId]/project/[spaceId]/settings/types'

function findItem(categories: ReturnType<typeof getSettingsCategories>, id: SettingSectionId) {
  for (const category of categories) {
    const item = category.items.find((i) => i.id === id)
    if (item) return { ...item, categoryId: category.id }
  }
  return undefined
}

describe('プロジェクト設定のメニュー', () => {
  it('管理者には「危険設定」が「データ管理」の中に出る', () => {
    const item = findItem(getSettingsCategories({ isAdmin: true }), 'danger')

    expect(item?.label).toBe('危険設定')
    expect(item?.categoryId).toBe('data')
  })

  it('管理者以外には「危険設定」を出さない', () => {
    expect(findItem(getSettingsCategories({ isAdmin: false }), 'danger')).toBeUndefined()
  })

  it('基本設定は管理者でなくても出る', () => {
    expect(findItem(getSettingsCategories({ isAdmin: false }), 'general')).toBeDefined()
  })

  it('「ディスク使用量」は「データ管理」の中に、管理者でなくても出る', () => {
    const item = findItem(getSettingsCategories({ isAdmin: false }), 'storage')

    expect(item?.label).toBe('ディスク使用量')
    expect(item?.categoryId).toBe('data')
  })

  describe('「営業」（営業機能のチェックの節）', () => {
    it('既定では出さない（許可リスト外の組織・付けられない人）', () => {
      expect(findItem(getSettingsCategories({ isAdmin: true }), 'crm')).toBeUndefined()
      expect(findItem(getSettingsCategories({ isAdmin: true, showCrm: false }), 'crm')).toBeUndefined()
    })

    it('showCrm のときだけ、「プロジェクト運用」の「メンバー」のすぐ下に出る', () => {
      const categories = getSettingsCategories({ isAdmin: false, showCrm: true })
      const item = findItem(categories, 'crm')
      expect(item?.label).toBe('営業')
      expect(item?.categoryId).toBe('project')
      const ids = categories.find((c) => c.id === 'project')!.items.map((i) => i.id)
      expect(ids.indexOf('crm')).toBe(ids.indexOf('members') + 1)
    })

    it('space の管理者（isAdmin）でなくても、付けられる人（showCrm）なら出る', () => {
      expect(findItem(getSettingsCategories({ isAdmin: false, showCrm: true }), 'crm')).toBeDefined()
    })
  })
})
