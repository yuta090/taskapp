import { describe, expect, it } from 'vitest'
import { sfLockedText, SF_LOCKED_TEXT } from '@/lib/crm/sfLocked'
import { customFieldErrorMessage } from '@/lib/crm/customFields'

describe('sfLockedText（Salesforce から同期している行の拒否 → 画面の文言）', () => {
  it('DB の crm_sf_locked（42501）は日本語の案内にする（英語のまま出さない）', () => {
    expect(sfLockedText({ code: '42501', message: 'crm_sf_locked: this record is synced from Salesforce' })).toBe(SF_LOCKED_TEXT)
    expect(sfLockedText({ code: '42501', message: 'crm_sf_locked: a contact of this account is synced from Salesforce' })).toContain('Salesforce')
  })
  it('ほかの 42501・ほかのエラー・形の違う値は null', () => {
    expect(sfLockedText({ code: '42501', message: 'permission denied' })).toBeNull()
    expect(sfLockedText({ code: '23503', message: 'crm_sf_locked: x' })).toBeNull()
    expect(sfLockedText(null)).toBeNull()
    expect(sfLockedText('crm_sf_locked')).toBeNull()
  })
  it('カスタム項目の保存の失敗でも同じ案内を出す（「権限がありません」にしない）', () => {
    expect(customFieldErrorMessage({ code: '42501', message: 'crm_sf_locked: this record is synced from Salesforce' }, 'x')).toBe(SF_LOCKED_TEXT)
    expect(customFieldErrorMessage({ code: '42501', message: 'other' }, 'x')).toBe('この操作の権限がありません')
  })
})
